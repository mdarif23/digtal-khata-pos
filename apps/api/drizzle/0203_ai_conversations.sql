CREATE TABLE ai_conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id integer NOT NULL REFERENCES businesses(id) ON DELETE CASCADE,
  actor_user_id integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title varchar(100) NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_conversations_owner_id_uq UNIQUE (business_id, actor_user_id, id)
);
--> statement-breakpoint
CREATE INDEX ai_conversations_owner_updated_idx ON ai_conversations (business_id, actor_user_id, updated_at, id);
--> statement-breakpoint
CREATE TABLE ai_conversation_turns (
  id serial PRIMARY KEY,
  business_id integer NOT NULL,
  actor_user_id integer NOT NULL,
  conversation_id uuid NOT NULL,
  request_id uuid NOT NULL,
  question varchar(2000) NOT NULL,
  answer jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_turns_conversation_owner_fk FOREIGN KEY (business_id, actor_user_id, conversation_id)
    REFERENCES ai_conversations (business_id, actor_user_id, id) ON DELETE CASCADE,
  CONSTRAINT ai_turns_business_request_uq UNIQUE (business_id, request_id)
);
--> statement-breakpoint
CREATE INDEX ai_turns_conversation_idx ON ai_conversation_turns (conversation_id, id);
