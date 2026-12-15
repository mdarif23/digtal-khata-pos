import { LegalPage } from "@/components/legal/legal-page";

export default function PrivacyPage() {
  return (
    <LegalPage
      banglaTitle="গোপনীয়তা নীতি"
      banglaIntro="ezPos কী তথ্য সংগ্রহ করে, কীভাবে ব্যবহার করে এবং আপনার কী কী বিকল্প আছে তা এই নীতিতে বলা হয়েছে। এটি এই ওয়েবসাইট ও ezPos পয়েন্ট অব সেল সেবার জন্য প্রযোজ্য।"
      title="Privacy Policy"
      updated="October 31, 2026"
      intro="This policy explains what information ezPos collects, what we do with it, and the choices you have. It applies to this website and the ezPos point of sale service."
      sections={[
        {
          heading: "Information we collect",
          bangla: [
            "নিবন্ধনের সময় নাম, ইমেইল, ফোন নম্বর (ঐচ্ছিক) ও পাসওয়ার্ড সংগ্রহ করি। পাসওয়ার্ডের শুধু সুরক্ষিত হ্যাশ সংরক্ষণ করি।",
            "ব্যবসার তথ্যের মধ্যে সেবা ব্যবহারের সময় দেওয়া পণ্য, বিক্রি, ক্রয়, ক্রেতা, সরবরাহকারী, খরচ ও প্রতিবেদনসহ সব তথ্য পড়ে। এগুলো আপনার ব্যবসার সম্পত্তি।",
            "নিরাপত্তার জন্য লগইন সেশনের সঙ্গে আইপি ঠিকানা ও ব্রাউজারের ইউজার এজেন্ট রাখি। সেবা পরিচালনা ও সুরক্ষার জন্য প্রয়োজনীয় অনুরোধের সাধারণ লগও রাখি।",
            "যোগাযোগ পাতা বা সহায়তার মাধ্যমে আপনার পাঠানো বার্তা সংগ্রহ করি।",
          ],
          paragraphs: [
            "Account information: when you register, we collect your name, email address, phone number (optional), and password (stored only as a secure hash).",
            "Business data: everything you enter while using the service — products, sales, purchases, customers, suppliers, expenses, and reports. This data belongs to your business.",
            "Technical data: login sessions (IP address and browser user agent, kept with session records for security), and basic request logs needed to operate and protect the service.",
            "Support data: messages you send us through the contact page or support channels.",
          ],
        },
        {
          heading: "How we use information",
          bangla: [
            "আপনি ও আপনার দল যাতে পিওএস চালাতে পারেন, সে জন্য ব্যবসার তথ্য শুধু আপনার ব্যবসার অ্যাকাউন্টের আওতায় সংরক্ষণ ও প্রক্রিয়া করি।",
            "অ্যাকাউন্ট সুরক্ষায় পরিচয় যাচাই, সেশন পরিচালনা, অনুরোধের হার সীমিত করা ও অপব্যবহার প্রতিরোধে তথ্য ব্যবহার করি।",
            "অ্যাকাউন্ট, সাবস্ক্রিপশন, বিল ও সহায়তার অনুরোধ নিয়ে প্রয়োজনীয় ইমেইল পাঠাই। সম্মতি ছাড়া বিপণনের ইমেইল পাঠাই না।",
            "ব্যবসা পরিচালনার জন্য পরিচয় বাদ দিয়ে সেবা ব্যবহারের সামগ্রিক পরিসংখ্যান ব্যবহার করি। তথ্য বিক্রি করি না বা কাউকে বিজ্ঞাপন দেখাতে আপনার ব্যবসার তথ্য ব্যবহার করি না।",
          ],
          paragraphs: [
            "To provide the service: storing and processing your business data so the POS works for you and your team, scoped strictly to your business account.",
            "To secure accounts: authentication, session management, rate limiting, and abuse prevention.",
            "To communicate with you: transactional email about your account, subscription, billing, and support requests. We do not send marketing email without your consent.",
            "To operate the business: aggregate, de-identified statistics about service usage. We do not sell your data, and we do not use your business data to advertise to anyone.",
          ],
        },
        {
          heading: "Cookies",
          bangla: [
            "আমরা অল্প কয়েকটি একান্ত প্রয়োজনীয় কুকি ব্যবহার করি। নিরাপদে লগইন বজায় রাখতে HttpOnly সেশন রিফ্রেশ কুকি ব্যবহার করি। বিজ্ঞাপন বা বিভিন্ন সাইটে অনুসরণের কুকি ব্যবহার করি না।",
          ],
          paragraphs: [
            "We use a small number of strictly necessary cookies: an HttpOnly session-refresh cookie that keeps you signed in securely. We do not use advertising or cross-site tracking cookies.",
          ],
        },
        {
          heading: "Data sharing",
          bangla: [
            "সেবা পরিচালনায় সহায়তাকারী প্রতিষ্ঠান, যেমন হোস্টিং, ইমেইল ও পেমেন্ট গেটওয়ে সেবাদাতাদের শুধু তাদের কাজের প্রয়োজনীয় তথ্য দিই।",
            "আইনি বাধ্যবাধকতা থাকলে বা সেবা ও ব্যবহারকারীদের নিরাপত্তা ও অধিকার রক্ষায় তথ্য প্রকাশ করতে পারি।",
          ],
          paragraphs: [
            "We share data only with service providers that help us operate the service — for example, hosting providers, email delivery providers, and payment gateways — and only the data each provider needs to do its job.",
            "We may disclose information if required by law, or to protect the security and rights of the service and its users.",
          ],
        },
        {
          heading: "Data security",
          bangla: [
            "পাসওয়ার্ড সল্টযুক্ত হ্যাশ হিসেবে রাখা হয়, সরাসরি পাঠযোগ্য অবস্থায় কখনো রাখা হয় না। অ্যাক্সেস টোকেনের মেয়াদ অল্প। রিফ্রেশ টোকেন হ্যাশ করে রাখা হয় এবং লগআউটে বাতিল হয়। অ্যাপ ও ডেটাবেসে প্রতিটি ব্যবসার তথ্যে প্রবেশাধিকার আলাদা রাখা হয়।",
            "কোনো ব্যবস্থাই পুরোপুরি নিরাপদ নয়। তথ্য সুরক্ষাকে আমরা চলমান দায়িত্ব হিসেবে দেখি। প্রতিষ্ঠানের ভেতরেও শুধু প্রয়োজন অনুযায়ী প্রবেশাধিকার দিই।",
          ],
          paragraphs: [
            "Passwords are stored as salted hashes and never in plain text. Access tokens are short-lived; refresh tokens are stored hashed and revoked on sign-out. Data access between businesses is isolated at the application and database level.",
            "No system is perfectly secure, and we treat the protection of your data as an ongoing responsibility, including limiting internal access to what operations require.",
          ],
        },
        {
          heading: "Data retention and deletion",
          bangla: [
            "অ্যাকাউন্ট সক্রিয় থাকা পর্যন্ত ব্যবসার তথ্য রাখি। অ্যাকাউন্ট বা সাবস্ক্রিপশন শেষ হলে তথ্য সংগ্রহের জন্য যুক্তিসংগত সময় দিয়ে পরে তা মুছে ফেলি। যোগাযোগের তথ্য থাকলে জানাই।",
            "অনুরোধের সমাধান ও সেবার মান বজায় রাখতে যত দিন প্রয়োজন সহায়তার রেকর্ড রাখি।",
          ],
          paragraphs: [
            "Your business data is retained while your account is active. After an account or subscription ends, data remains retrievable for a reasonable grace period and is then deleted, with notice where we have your contact details.",
            "Support records are kept as long as needed to handle your requests and for service quality.",
          ],
        },
        {
          heading: "Your choices",
          bangla: [
            "সেটিংসে অ্যাকাউন্টের তথ্য দেখতে ও সংশোধন করতে পারেন। আমাদের সঙ্গে যোগাযোগ করে ব্যবসার তথ্য রপ্তানি বা অ্যাকাউন্ট মুছে ফেলার অনুরোধ করতে পারেন।",
            "নীতি বা তথ্য ব্যবস্থাপনা নিয়ে প্রশ্ন থাকলে যোগাযোগ পাতা থেকে জানান।",
          ],
          paragraphs: [
            "You can access and correct your account information in your account settings, request an export of your business data, or request deletion of your account by contacting us.",
            "If you have questions about this policy or how your data is handled, contact us through the contact page.",
          ],
        },
      ]}
    />
  );
}
