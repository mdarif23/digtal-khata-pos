import { and, desc, eq, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { aiConversations as conversations, aiConversationTurns as turns } from "../../db/schema/aiConversations.js";
import { db } from "../../db/schema/index.js";
import { hasPermission } from "../../middleware/permissions.js";
import { NotFoundError } from "../../utils/handleError.js";
import { resolvedAssistantScopeSchema, type AssistantAccess, type AssistantContext, type AssistantScope } from "./aiAccess.js";
import { businessAnswerSchema } from "./aiBusinessTools.js";
import { assistantNotesSchema } from "./aiExplanation.js";
import { helpTopicSchema, readHelpTopic } from "./aiProductHelp.js";
import { draftKindSchema } from "./aiDrafts.js";

export const storedAnswerSchema = z.strictObject({
  requestId: z.uuid(), scope: resolvedAssistantScopeSchema, results: businessAnswerSchema.array().max(5), message: z.string().max(4000),
  reason: z.enum(["unsupported", "unavailable"]).optional(),
  notes: assistantNotesSchema.optional(),
  help: z.strictObject({ key: helpTopicSchema, href: z.string().startsWith("/"), title: z.string(), steps: z.array(z.string()), version: z.literal(1) }).optional(),
  scenarioSalesChange: z.number().int().min(-100).max(500).optional(),
  draftKind: draftKindSchema.optional(),
});
type StoredAnswer = z.input<typeof storedAnswerSchema>;
type Owner = Pick<AssistantAccess, "businessId" | "actorUserId">;
const pageSize = 30;

const ownerFilter = (owner: Owner) => and(eq(conversations.businessId, owner.businessId), eq(conversations.actorUserId, owner.actorUserId));
const ownsConversation = (owner: Owner, id: string) => and(ownerFilter(owner), eq(conversations.id, id));
const missing = () => new NotFoundError("Assistant chat not found.");

export async function listAssistantChats(owner: Owner, page: number, search: string) {
  const rows = await db.select({ id: conversations.id, title: conversations.title, updatedAt: conversations.updatedAt })
    .from(conversations).where(and(ownerFilter(owner), search ? sql`strpos(lower(${conversations.title}), lower(${search})) > 0` : undefined))
    .orderBy(desc(conversations.updatedAt), desc(conversations.id)).limit(pageSize + 1).offset((page - 1) * pageSize);
  return { chats: rows.slice(0, pageSize), hasMore: rows.length > pageSize };
}

export async function createAssistantChat(owner: Owner, title: string) {
  const [chat] = await db.insert(conversations).values({ businessId: owner.businessId, actorUserId: owner.actorUserId, title })
    .returning({ id: conversations.id, title: conversations.title, updatedAt: conversations.updatedAt });
  if (!chat) throw new Error("Assistant chat could not be created.");
  return chat;
}

export async function getAssistantChat(owner: Owner, id: string) {
  const [chat] = await db.select({ id: conversations.id, title: conversations.title, updatedAt: conversations.updatedAt })
    .from(conversations).where(ownsConversation(owner, id));
  if (!chat) throw missing();
  return chat;
}

export async function renameAssistantChat(owner: Owner, id: string, title: string) {
  const [chat] = await db.update(conversations).set({ title }).where(ownsConversation(owner, id))
    .returning({ id: conversations.id, title: conversations.title, updatedAt: conversations.updatedAt });
  if (!chat) throw missing();
  return chat;
}

export async function deleteAssistantChat(owner: Owner, id: string) {
  const [chat] = await db.delete(conversations).where(ownsConversation(owner, id)).returning({ id: conversations.id });
  if (!chat) throw missing();
}

export async function saveAssistantTurn(owner: Owner, id: string, question: string, answer: StoredAnswer) {
  return db.transaction(async (tx) => {
    const [chat] = await tx.update(conversations).set({ updatedAt: sql`statement_timestamp()` })
      .where(ownsConversation(owner, id)).returning({ id: conversations.id });
    if (!chat) throw missing();
    const [turn] = await tx.insert(turns).values({ businessId: owner.businessId, actorUserId: owner.actorUserId,
      conversationId: id, question, requestId: answer.requestId, answer })
      .returning({ id: turns.id, createdAt: turns.createdAt });
    if (!turn) throw new Error("Assistant turn could not be saved.");
    return { ...turn, question, answer, restricted: false as const };
  });
}

function canReadTurn(access: AssistantAccess, scope: AssistantScope, answer: z.output<typeof storedAnswerSchema>,
  canReadMetric: (context: AssistantContext, metric: string) => boolean) {
  const scopeAllowed = scope.kind === "business" ? access.businessWide : scope.ids.every((id) => access.locationIds.includes(id));
  return scopeAllowed && (!answer.help || Boolean(readHelpTopic(answer.help.key, access.permissions))) &&
    (answer.scenarioSalesChange === undefined || access.businessWide) && answer.results.every((result) => canReadMetric({ ...access, scope }, result.metric) &&
    (result.detailPermissions ?? []).every((permission) => hasPermission(access.permissions, permission)) &&
    (result.current.status !== "available" || !("knownInventoryCost" in result.current.values) ||
      hasPermission(access.permissions, "products.view_cost")));
}

export async function readAssistantTurn(access: AssistantAccess, chatId: string, turnId: number,
  canReadMetric: (context: AssistantContext, metric: string) => boolean) {
  const [row] = await db.select({ answer: turns.answer }).from(turns).where(and(eq(turns.conversationId, chatId),
    eq(turns.id, turnId), eq(turns.businessId, access.businessId), eq(turns.actorUserId, access.actorUserId)));
  const answer = storedAnswerSchema.safeParse(row?.answer);
  if (!answer.success || !canReadTurn(access, answer.data.scope, answer.data, canReadMetric)) throw missing();
  return answer.data;
}

export async function readAssistantChat(access: AssistantAccess, id: string, before: number | undefined,
  canReadMetric: (context: AssistantContext, metric: string) => boolean) {
  const chat = await getAssistantChat(access, id);
  const rows = await db.select().from(turns).where(and(eq(turns.conversationId, id), eq(turns.businessId, access.businessId),
    eq(turns.actorUserId, access.actorUserId), before === undefined ? undefined : lt(turns.id, before)))
    .orderBy(desc(turns.id)).limit(pageSize + 1);
  const page = rows.slice(0, pageSize);
  return { chat, before: rows.length > pageSize ? page.at(-1)!.id : null, turns: page.map((row) => {
    const identity = { id: row.id, createdAt: row.createdAt };
    const answer = storedAnswerSchema.safeParse(row.answer);
    if (!answer.success || !canReadTurn(access, answer.data.scope, answer.data, canReadMetric)) {
      return { ...identity, restricted: true as const };
    }
    return { ...identity, restricted: false as const, question: row.question, answer: answer.data };
  }) };
}
