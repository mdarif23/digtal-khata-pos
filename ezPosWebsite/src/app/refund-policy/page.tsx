import { LegalPage } from "@/components/legal/legal-page";

export default function RefundPolicyPage() {
  return (
    <LegalPage
      banglaTitle="টাকা ফেরত নীতি"
      banglaIntro="এই নীতি ezPos সাবস্ক্রিপশন বাতিল, ছোট প্যাকেজে যাওয়া ও টাকা ফেরতের প্রক্রিয়া ব্যাখ্যা করে। এটি ব্যবহারের শর্তাবলির অংশ।"
      title="Refund Policy"
      updated="October 31, 2026"
      intro="This policy explains how cancellations, downgrades, and refunds work for ezPos subscriptions. It forms part of our Terms and Conditions."
      sections={[
        {
          heading: "Cancelling a subscription",
          bangla: [
            "অ্যাকাউন্ট সেটিংস থেকে যেকোনো সময় পেইড সাবস্ক্রিপশন বাতিল করতে পারেন। পরবর্তী নবায়ন বন্ধ হবে। যে মেয়াদের টাকা দিয়েছেন তার শেষ পর্যন্ত পুরো সেবা পাবেন।",
            "বাতিলের জন্য কোনো ফি নেই।",
          ],
          paragraphs: [
            "You can cancel a paid subscription at any time from your account settings. Cancelling stops the next renewal; you keep full access until the end of the period you have already paid for.",
            "We do not charge cancellation fees.",
          ],
        },
        {
          heading: "Refunds",
          bangla: [
            "মাসিক প্যাকেজের টাকা দেওয়ার ৭ দিনের মধ্যে বাতিল করলে এবং এ সময় উল্লেখযোগ্যভাবে সেবা ব্যবহার না করলে যোগাযোগ করুন। আমরা ওই পেমেন্টের পুরো টাকা ফেরত দেব। এরপর বাতিল করলে পরিশোধিত মেয়াদ শেষ হওয়া পর্যন্ত সেবা চলবে এবং আর নবায়ন হবে না।",
            "বার্ষিক প্যাকেজের প্রতিটি নবায়নের টাকা দেওয়ার পর একই ৭ দিনের পূর্ণ ফেরতের সুযোগ প্রযোজ্য। এরপর বাতিল করলে মেয়াদ শেষ হওয়া পর্যন্ত সেবা সক্রিয় থাকবে।",
            "অনুমোদিত টাকা যে মাধ্যমে পরিশোধ করেছিলেন সেই মাধ্যমেই ফিরবে। সেবাদাতাভেদে টাকা জমা হতে ৫–১০ কর্মদিবস লাগতে পারে।",
          ],
          paragraphs: [
            "Monthly plans: if you cancel within 7 days of a payment and have not used the service meaningfully in that period, contact us and we will refund that payment in full. After that, the paid period runs to its end and does not renew.",
            "Yearly plans: the same 7-day full-refund window applies after each renewal payment. After the window, a yearly plan can be cancelled with the remaining period kept active until its end.",
            "Approved refunds are returned through the original payment method. Depending on the payment provider, it can take 5–10 business days for the amount to appear.",
          ],
        },
        {
          heading: "Failed and duplicate payments",
          bangla: [
            "একই টাকা দুবার কাটা হলে বা সাবস্ক্রিপশন বাতিলের পর টাকা কাটা হলে জানান। পেমেন্টের রেকর্ড যাচাই করে অতিরিক্ত টাকা পুরোটা ফেরত দেব।",
            "পেমেন্ট ব্যর্থ হলে আবার চেষ্টা করব এবং আপনাকে জানাব। স্থগিতের আগে পেমেন্ট সম্পন্ন করার জন্য অতিরিক্ত সময় পাবেন। ব্যর্থ পেমেন্টে ফেরত দেওয়ার মতো টাকা থাকে না।",
          ],
          paragraphs: [
            "If a payment was charged twice or charged after your subscription was already cancelled, contact us — we will verify it against our payment records and refund the excess in full.",
            "If a payment fails, we will retry and notify you. You will have a grace period to complete payment before the subscription is suspended; no refund is involved in a failed payment.",
          ],
        },
        {
          heading: "Trials",
          bangla: [
            "বিনা মূল্যের ট্রায়ালে টাকা বা আগাম পেমেন্টের তথ্য লাগে না, তাই ফেরতের বিষয় নেই। ট্রায়াল শেষে সাবস্ক্রিপশন নিলে প্রথম পেমেন্টে ওপরের সাধারণ ফেরতের শর্ত প্রযোজ্য।",
          ],
          paragraphs: [
            "Free trials carry no charge and no payment information up front, so there is nothing to refund. If you subscribe at the end of a trial, the normal refund terms above apply to that first payment.",
          ],
        },
        {
          heading: "How to request a refund",
          bangla: [
            "যোগাযোগ পাতা থেকে অ্যাকাউন্টের ইমেইল ও পেমেন্টের আনুমানিক তারিখসহ অনুরোধ পাঠান। দুই কর্মদিবসের মধ্যে অনুরোধ পর্যালোচনা করে ইমেইলে ফল জানাই।",
            "ভোক্তা অধিকার সুরক্ষা আইনে অন্য কিছু আবশ্যক না হলে এই পাতার শর্ত অনুযায়ী টাকা ফেরতের সিদ্ধান্ত হয়। এটি ব্যক্তিগত বিবেচনার বিষয় নয়।",
          ],
          paragraphs: [
            "Send a request through the contact page with the email address on the account and the approximate date of the payment. We review requests within two business days and confirm the outcome by email.",
            "Refunds are decided by the terms on this page — they are not discretionary — except where consumer-protection law requires otherwise.",
          ],
        },
      ]}
    />
  );
}
