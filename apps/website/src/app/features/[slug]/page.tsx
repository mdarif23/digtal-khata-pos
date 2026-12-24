import { Detail } from "@/components/marketing/sections";
export default async function Page({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  return <Detail slug={(await params).slug} shop={false} />;
}
