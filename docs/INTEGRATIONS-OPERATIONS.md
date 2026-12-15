# Store monitoring and reconciliation

## Where to start

In Account → Integrations, choose the business and find **Store operations**. The page lists connections assigned to you. A hidden store may belong to another branch. Ask the owner to check your assignment before adding a new connection.

- **Check stores** updates the snapshot every minute or every five minutes. Choose **Manually** to use the page refresh button. Automatic checks pause when the page is hidden, setup is open, a secret is on screen or a change is being saved.
- **Page alerts** can show all stores with issues, payment issues alone, or no summary. The setting applies to this page. The individual warnings stay visible. No email or SMS is sent by this control.
- **Sync history** shows seven Dhaka calendar days. The bars count success and error log entries, including retries. Today is incomplete. An old error may already be fixed. Use the eight most recent errors to find the relevant activity IDs.
- **Download diagnostics** saves a JSON file on this device. It includes the store ID, counts, snapshot time and incident IDs. It omits keys, customer data, URLs, raw error text and staff history. Share only with an authorized support contact.
- If a refresh fails, the last snapshot stays visible with a warning. Refresh successfully before acting on it. A failed refresh does not mean your store disconnected.

## Resolve an issue

Choose **Investigate** on the affected store. Confirm the store number and branch. Open the sync queue to see the job status. Only retry a job for which the system offers a retry. If a refund result is uncertain, check the gateway and the original receipt first.

| Finding | What to compare |
| --- | --- |
| Store order differs | Compare the external order number, individual variation IDs, quantities and total. A conflicting change leaves the existing reservation for review. |
| Payment or bank reference differs | Open the original merchant account. Match the transaction, bank reference, paid amount and currency. Check whether an earlier receipt already exists. |
| Provider unavailable or risk check failed | Keep the payment under review. Verify the original transaction before recording another receipt or releasing goods. |
| Payment or refund statement differs | Review the original imported statement in Finance. Compare the matched order and gross amount before fees. Resolve duplicate or ambiguous lines before approving the payout. |
| Stock differs | Check the linked variation, location, active holds and stock buffer. Confirm the intended quantity before sending stock. |

The daily scan starts after 02:00 Bangladesh time. It compares recent online payment sessions aged 30 minutes to 48 hours, plus local integrity checks and linked statement lines. A clean report cannot confirm a missing statement or a statement line without a linked sale. Review unmatched statements separately in Finance. The scan never initiates a payment or refund.

## বাংলা নির্দেশনা

অ্যাকাউন্ট → ইন্টিগ্রেশন থেকে সঠিক ব্যবসা বেছে **স্টোর পরিচালনা** খুলুন। আপনার শাখায় অনুমোদিত স্টোরগুলো এখানে দেখা যায়। স্টোর না দেখালে নতুন করে সংযোগ দেওয়ার আগে মালিকের কাছে শাখার অনুমতি যাচাই করুন।

- **স্টোর যাচাই** থেকে প্রতি মিনিটে, প্রতি ৫ মিনিটে বা নিজে যাচাই করার বিকল্প বেছে নিন। পাতা আড়ালে থাকলে বা সেটআপ চললে যাচাই থামবে।
- **পাতায় সতর্কতা** থেকে সব সমস্যা, শুধু পেমেন্ট বা বন্ধ বেছে নিতে পারবেন। এই সেটিং থেকে ইমেইল বা এসএমএস যায় না।
- **সিঙ্কের ইতিহাস** থেকে ঢাকার তারিখ অনুযায়ী সাত দিনের সফল ও ব্যর্থ কাজের সংখ্যা দেখুন। একই কাজ আবার করলে সেটিও গণনায় আসে। পুরোনো ত্রুটি ইতিমধ্যে ঠিক হয়ে থাকতে পারে।
- হালনাগাদ ব্যর্থ হলে আগের তথ্য দেখাবে। আবার রিফ্রেশ করে বর্তমান অবস্থা নিশ্চিত করুন। **রিপোর্ট ডাউনলোড করুন** দিয়ে স্টোর ও ত্রুটির আইডি সংরক্ষণ করতে পারবেন। শুধু অনুমোদিত সহায়তাকারীকে দিন।
- **বিস্তারিত দেখুন** থেকে অর্ডার নম্বর, ভ্যারিয়েন্ট, পরিমাণ, মোট দাম ও শাখার মজুত মেলান। কোনো অমিল থাকলে পুরোনো অর্ডারের সংরক্ষিত মজুত ও পেমেন্ট যাচাই করে ব্যবস্থা নিন।
- প্রতিদিন বাংলাদেশ সময় রাত ২টার পর যাচাই চলে। পেমেন্ট বা ফেরতের অমিল হলে মূল মার্চেন্ট অ্যাকাউন্ট, ব্যাংকের রেফারেন্স ও ফি কাটার আগের পরিমাণ মিলিয়ে দেখুন। একই টাকা আবার ফেরত দেবেন না। ফাইন্যান্সে অর্ডারের সঙ্গে সংযোগহীন বিবরণী আলাদা করে দেখুন।
