import { currentDocument, documentHtml, type CounterReceiptDetail, type BranchQuoteDetail } from "@ezpos/pos-core";
import * as Print from "expo-print";
import { Alert, Share } from "react-native";
import { Button } from "../ui";

export type DocumentTools = {
  request: <T>(body: unknown) => Promise<T>;
  run: (work: () => Promise<void>) => Promise<void>;
  busy: boolean;
  bn: boolean;
};
export function DocumentActions({ doc, request, run, busy, bn }: DocumentTools & {
  doc: CounterReceiptDetail | BranchQuoteDetail;
}) {
  const t = (en:string, b:string) => bn ? b : en;
  const button = (title:string,action:()=>void,quiet=false,disabled=false) =>
    <Button title={title} onPress={action} quiet={quiet} disabled={busy||disabled}/>;
  const copy="invoice" in doc;
  return <>
    {button(copy?t("Print receipt","রসিদ প্রিন্ট"):t("Print quotation","কোটেশন প্রিন্ট"),()=>run(async()=>{
      const text=await currentDocument(request,doc);
      await Print.printAsync({html:documentHtml(text)});
    }),true)}
    {button(copy?t("Share receipt","রসিদ শেয়ার"):t("Share quotation","কোটেশন শেয়ার"),()=>run(async()=>{
      const message=await currentDocument(request,doc);
      await Share.share({message});
    }),true)}
    {copy && doc.linkAvailable && button(t("Share public link","পাবলিক লিংক শেয়ার"),()=>Alert.alert(
      t("Share this receipt?","এই রসিদটি শেয়ার করবেন?"),
      t("Anyone with the link can view this receipt for 24 hours.","লিংকটি দিয়ে ২৪ ঘণ্টা রসিদ দেখা যাবে।"),
      [{text:t("Cancel","বাতিল"),style:"cancel"},{text:t("Create link","লিংক তৈরি"),onPress:()=>run(async()=>{
        const link=await request<{url:string}>({action:"receiptLink",id:doc.id});
        await Share.share({message:link.url});
      })}]),true)}
  </>;
}
