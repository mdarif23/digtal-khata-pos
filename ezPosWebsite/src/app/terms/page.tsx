import { LegalPage } from "@/components/legal/legal-page";

const UPDATED = "October 31, 2026";

export default function TermsPage() {
  return (
    <LegalPage
      banglaTitle="ব্যবহারের শর্তাবলি"
      banglaIntro="এই শর্তগুলো ezPos ওয়েবসাইট, পয়েন্ট অব সেল অ্যাপ ও ezPos দলের সংশ্লিষ্ট সেবার ক্ষেত্রে প্রযোজ্য। অ্যাকাউন্ট খুললে বা সেবা ব্যবহার করলে আপনি এই শর্তে সম্মতি দেন।"
      title="Terms and Conditions"
      updated={UPDATED}
      intro="These terms govern your use of the ezPos website, the ezPos point of sale application, and any related services operated by the ezPos team. By creating an account or using the service, you agree to these terms."
      sections={[
        {
          heading: "The service",
          bangla: [
            "ezPos খুচরা ব্যবসার জন্য ব্রাউজারভিত্তিক পয়েন্ট অব সেল সেবা। এতে কাউন্টারে বিল করা, স্টক, ক্রয় ও সরবরাহকারীর খাতা, ক্রেতা ও বাকি হিসাব, খরচ, প্রতিবেদন এবং সংশ্লিষ্ট কাজ করা যায়।",
            "এই সেবা ব্যবসার জন্য। প্রতিটি অ্যাকাউন্ট একটি ব্যবসার। যিনি অ্যাকাউন্ট খোলেন তিনিই এর মালিক এবং তাঁর আমন্ত্রিত সবাই কীভাবে অ্যাকাউন্ট ব্যবহার করেন তার দায়িত্ব তাঁর।",
          ],
          paragraphs: [
            "ezPos is a web-based point of sale service for retail businesses. It includes counter billing, inventory management, purchasing and supplier ledgers, customer and due management, expense tracking, reporting, and related features, accessed through your web browser.",
            "The service is provided to businesses. Each account belongs to one business, and the person who creates the account is its owner and is responsible for how the account is used by everyone they invite.",
          ],
        },
        {
          heading: "Accounts and security",
          bangla: [
            "নিবন্ধনের সময় সঠিক তথ্য দিন, পাসওয়ার্ড গোপন রাখুন এবং অনুমতি ছাড়া কেউ অ্যাকাউন্টে ঢুকলে অবিলম্বে আমাদের জানান।",
            "আপনার নির্ধারিত ভূমিকা ও অনুমতি নিয়ে আমন্ত্রিত দলের সদস্যরা যে কাজ করেন তা সহ অ্যাকাউন্টের সব কাজের দায়িত্ব আপনার।",
          ],
          paragraphs: [
            "You must provide accurate information when registering, keep your password confidential, and notify us immediately of any unauthorized access to your account.",
            "You are responsible for the activity that happens in your account, including the actions of team members you invite with roles and permissions you configure.",
          ],
        },
        {
          heading: "Trials, subscriptions and billing",
          bangla: [
            "নতুন অ্যাকাউন্টে নিবন্ধনের সময় প্রযোজ্য সুবিধার বিনা মূল্যের ট্রায়াল শুরু হয়। সাইন আপের সময় মেয়াদ দেখানো হয়।",
            "মূল্য তালিকায় মাসিক ও বার্ষিক প্যাকেজের সুবিধা, ব্যবহারের সীমা ও দাম দেখানো হয়। অন্যথা বলা না থাকলে দাম বাংলাদেশি টাকায় (BDT)। আইনে প্রয়োজন হলে প্রযোজ্য কর অন্তর্ভুক্ত থাকতে পারে।",
            "নবায়নের তারিখের আগে বাতিল না করলে পরবর্তী মেয়াদের জন্য সাবস্ক্রিপশন নবায়ন হয়। পেমেন্ট ব্যর্থ হলে আপনাকে জানানো হবে এবং সাবস্ক্রিপশন স্থগিতের আগে টাকা পরিশোধের জন্য অতিরিক্ত সময় দেওয়া হবে।",
            "প্যাকেজ কমানো, বাড়ানো, বাতিল করা ও টাকা ফেরতের ক্ষেত্রে আমাদের ফেরত নীতির প্রক্রিয়া প্রযোজ্য। ওই নীতি এই শর্তের অংশ।",
          ],
          paragraphs: [
            "New accounts start with a free trial of the features in effect at the time of registration. The duration of the trial is shown when you sign up.",
            "Paid subscription plans are offered on monthly and yearly terms, with the features, usage limits, and prices described on the pricing page. Prices are stated in Bangladeshi Taka (BDT) unless stated otherwise and may include applicable taxes where required by law.",
            "Subscriptions renew for successive periods unless cancelled before the renewal date. If a payment fails, you will be notified and given a grace period to complete payment before the subscription is suspended.",
            "Downgrades, upgrades, cancellations, and refunds follow the process described in our Refund Policy, which forms part of these terms.",
          ],
        },
        {
          heading: "Acceptable use",
          bangla: [
            "আপনি বেআইনি কাজে সেবা ব্যবহার করবেন না, অন্য গ্রাহকের তথ্য পাওয়ার চেষ্টা করবেন না, সেবার অবকাঠামো পরীক্ষা বা ব্যাহত করবেন না এবং লিখিত অনুমতি ছাড়া সেবা ব্যবহারের অধিকার পুনরায় বিক্রি করবেন না।",
            "শর্ত ভাঙলে আমরা অ্যাকাউন্ট স্থগিত বা বন্ধ করতে পারি। সম্ভব হলে আগে জানাব।",
          ],
          paragraphs: [
            "You agree not to use the service for unlawful activity, not to attempt to access other customers' data, not to probe or disrupt the service's infrastructure, and not to resell access to the service without written permission.",
            "We may suspend or terminate accounts that violate these terms, with notice where practical.",
          ],
        },
        {
          heading: "Your data",
          bangla: [
            "ezPos-এ দেওয়া পণ্য, বিক্রি, ক্রেতা, সরবরাহকারী ও প্রতিবেদনসহ ব্যবসার সব তথ্যের অধিকার আপনার। গোপনীয়তা নীতি অনুযায়ী শুধু আপনাকে সেবা দিতেই আমরা এই তথ্য ব্যবহার করি।",
            "আপনি ব্যবসার তথ্য রপ্তানি করতে বা মুছে ফেলার অনুরোধ করতে পারেন। সাবস্ক্রিপশন শেষ হলে তথ্য মুছে ফেলার আগে তা সংগ্রহের জন্য যুক্তিসংগত সময় দেব। যোগাযোগের তথ্য থাকলে আগেই জানাব।",
          ],
          paragraphs: [
            "You retain all rights to the business data you enter into ezPos — your products, sales, customers, suppliers, and reports. We use it only to provide the service to you, as described in our Privacy Policy.",
            "You may export or request deletion of your business data. If your subscription ends, we will make your data available for retrieval for a reasonable period before deletion, and we will notify you beforehand where we have your contact details.",
          ],
        },
        {
          heading: "Availability and changes",
          bangla: [
            "সেবা সচল ও সঠিক রাখতে আমরা কাজ করি। আইন যতটা অনুমতি দেয়, ততটা পর্যন্ত সেবা বর্তমান অবস্থায় কোনো ধরনের নিশ্চয়তা ছাড়া দেওয়া হয়। সেবা না পাওয়ার কারণে পরোক্ষ বা ফলস্বরূপ ক্ষতির জন্য আইনে অনুমোদিত সীমা পর্যন্ত আমরা দায়ী নই।",
            "সুবিধা ও শর্ত পরিবর্তন করতে পারি। শর্তে গুরুত্বপূর্ণ পরিবর্তন কার্যকর হওয়ার আগে জানাব। এরপর ব্যবহার চালিয়ে গেলে পরিবর্তনে আপনার সম্মতি আছে বলে ধরা হবে।",
          ],
          paragraphs: [
            "We work to keep the service available and correct, but the service is provided on an as-is basis without warranties of any kind to the extent permitted by law. We are not liable for indirect or consequential losses arising from unavailability, to the extent permitted by law.",
            "We may change the features of the service and these terms. Material changes to the terms will be communicated before they take effect, and continued use after that constitutes acceptance.",
          ],
        },
        {
          heading: "Governing law",
          bangla: [
            "এ শর্তগুলো বাংলাদেশের আইন অনুযায়ী পরিচালিত হয়। বিরোধ বাংলাদেশের আদালতে নিষ্পত্তি হবে।",
            "শর্ত নিয়ে প্রশ্ন থাকলে যোগাযোগ পাতা থেকে পাঠাতে পারেন।",
          ],
          paragraphs: [
            "These terms are governed by the laws of Bangladesh, and disputes will be resolved in the courts of Bangladesh.",
            "Questions about these terms can be sent through the contact page.",
          ],
        },
      ]}
    />
  );
}
