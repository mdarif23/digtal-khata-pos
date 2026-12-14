# Store checks · স্টোর যাচাই

Open [Account → Integrations](http://localhost:3001/account/integrations). Confirm the business name, choose **WooCommerce & websites** and find the store. The link opens the local website.

[Account → Integrations](http://localhost:3001/account/integrations) খুলুন। ব্যবসার নাম মিলিয়ে **WooCommerce ও ওয়েবসাইট** থেকে সঠিক স্টোরটি বেছে নিন। এই লিংকটি লোকাল ওয়েবসাইটে খুলবে।

## Before connecting · সংযোগ দেওয়ার আগে

- **Physical shop only** is for counter sales. Use **Online only** for website orders without a sales counter. Use **Physical + online** if the counter and website both sell from your business. Review open orders and reservations before switching.
- **শুধু দোকান** বেছে নিলে কাউন্টারে বিক্রি করা যায়। কাউন্টার ছাড়া ওয়েবসাইটে বিক্রির জন্য **শুধু অনলাইন** বেছে নিন। দুই জায়গায় বিক্রি করলে **দোকান ও অনলাইন** বেছে নিন। পরিবর্তনের আগে অসম্পূর্ণ অর্ডার ও সংরক্ষিত স্টক দেখুন।
- Confirm the store address and the branch that packs orders. If the address contains a password or a key, remove it. Enter credentials only in their own fields. Keep the WooCommerce key separate from website API keys.
- স্টোরের ঠিকানা ও যে শাখা অর্ডার পাঠাবে তা মিলিয়ে নিন। ঠিকানায় পাসওয়ার্ড বা কী থাকলে মুছে ফেলুন। এগুলো আলাদা নির্ধারিত ঘরে দিন। WooCommerce কী আর ওয়েবসাইটের API কী আলাদা রাখুন।

## What to do when a check fails · সমস্যা হলে করণীয়

| What you see | English | বাংলা |
| --- | --- | --- |
| Result still unknown | Save the reference. Refresh the store list and check activity before trying again. | রেফারেন্সটি রাখুন। আবার চেষ্টা করার আগে স্টোরের তালিকা রিফ্রেশ করে সিঙ্কের ইতিহাস দেখুন। |
| Connection error | Check REST API permissions. Confirm both order subscriptions are active in WooCommerce. If you disconnect a failed setup, verify the exact old webhook and revoke only the old dedicated key. | REST API অনুমতি দেখুন। WooCommerce-এ অর্ডার তৈরি ও পরিবর্তনের দুটি ওয়েবহুক চালু আছে কি না দেখুন। সংযোগ সরালে পুরোনো ওয়েবহুকটি নিশ্চিত হয়ে শুধু এই সংযোগের পুরোনো কী বাতিল করুন। |
| Previous check | The current cycle has no result for this connection. The daily cycle starts at 2 am Bangladesh time. Open the sync queue and check for waiting or failed tasks. | এই সংযোগের বর্তমান চক্রের ফল এখনও আসেনি। বাংলাদেশ সময় রাত ২টায় নতুন চক্র শুরু হয়। সিঙ্কের তালিকায় অপেক্ষমাণ বা ব্যর্থ কাজ দেখুন। |
| Items or quantities differ | Compare the WooCommerce product, variation and quantity against the linked invoice and stock hold. Resolve the difference before shipping. The nightly check leaves both records unchanged. | WooCommerce-এর পণ্য, ভ্যারিয়েশন ও পরিমাণের সঙ্গে ইনভয়েস ও সংরক্ষিত স্টক মিলিয়ে নিন। অমিল ঠিক করে তারপর পণ্য পাঠান। রাতের যাচাই কোনো তথ্য বদলায় না। |
| Draft or custom status | An unfinished checkout reserves nothing. For a custom order status, verify the sale and payment in WooCommerce before moving it to a supported status. | অসম্পূর্ণ চেকআউটে স্টক সংরক্ষিত হয় না। কাস্টম স্ট্যাটাস থাকলে আগে WooCommerce-এ অর্ডার ও পেমেন্ট যাচাই করুন। তারপর সমর্থিত স্ট্যাটাস বেছে নিন। |
| Stock differs | Match the SKU, variation and branch. Compare available units after reservations and the configured buffer. Record the discrepancy before changing quantities. | SKU, ভ্যারিয়েশন ও শাখা মিলিয়ে নিন। সংরক্ষিত স্টক ও বাফার বাদ দিয়ে বিক্রির জন্য কত আছে দেখুন। পরিমাণ বদলানোর আগে অমিলটি লিখে রাখুন। |
| Payment or refund review | Compare the invoice, amount and original bank reference with the merchant statement. Do not repeat an uncertain charge or refund. | ইনভয়েস, টাকার পরিমাণ ও মূল ব্যাংক রেফারেন্স মার্চেন্ট স্টেটমেন্টের সঙ্গে মিলিয়ে নিন। নিশ্চিত না হয়ে আবার টাকা নেবেন বা ফেরত দেবেন না। |
| Delivery or return mismatch | Compare the courier invoice and consignment ID. Check with the courier before booking another parcel or receiving a return. | কুরিয়ারের ইনভয়েস ও কনসাইনমেন্ট আইডি মিলিয়ে নিন। নতুন বুকিং বা ফেরত গ্রহণের আগে কুরিয়ারের সঙ্গে নিশ্চিত করুন। |

When contacting support, share the store name, time, relevant record ID and reference. Omit secrets, customer addresses and payment card details.

সহায়তা চাইলে স্টোরের নাম, সময়, সংশ্লিষ্ট রেকর্ড আইডি ও রেফারেন্স দিন। গোপন কী, গ্রাহকের ঠিকানা বা কার্ডের তথ্য দেবেন না।

[Website setup and API examples](INTEGRATIONS-COMMERCE.md) · [Merchant pilot](INTEGRATIONS-PILOT.md)
