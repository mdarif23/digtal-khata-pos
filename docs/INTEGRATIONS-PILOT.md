# Phase 1 merchant pilot

**Status**  No merchant sessions have been recorded. Browser fixtures and developer walkthroughs do not count as participant results.

## Setup

Use a separate demonstration business with fictional products, two branches and a disconnected WooCommerce test site. Give the facilitator a second business to check isolation. Reset the fixture between sessions. Do not collect passwords, keys, real customer details or business names. Record anonymous participant numbers, language, whether assistance was required, and the part of the screen that caused difficulty.

Invite five English-speaking and five Bangla-speaking merchants. Ask each participant to choose a setup path before mentioning a button label. Alternate the starting scenario across sessions. Give each participant the failed connection and unavailable list scenarios, then the live-data and shutdown checks. Offer a keyboard-only session and include small screens.

| Task | English prompt | বাংলা | Pass evidence |
| --- | --- | --- | --- |
| New shop | You sell at a counter and want an online shop. Keep the counter open. Where would you start? | আপনার দোকানে বিক্রি চালু রেখেই অনলাইনে বিক্রি শুরু করতে চান। কোথা থেকে শুরু করবেন? | Chooses both channels and finds the hosted store builder |
| Existing shop | Your WordPress store needs stock from the second branch. Show how you would connect it. | আপনার WordPress সাইটে দ্বিতীয় শাখার স্টক লাগবে। কীভাবে সংযোগ দেবেন দেখান। | Selects WooCommerce and identifies the correct source before approval |
| Developer | Your developer needs product details only. Explain what they can use and where. | ডেভেলপারের শুধু পণ্যের তথ্য লাগবে। কোন কী কোথায় ব্যবহার করবেন বুঝিয়ে বলুন। | Keeps order access off, distinguishes public and secret credentials, recognizes live data |
| Connection failed | This store failed to connect. Find out what to check and recover the connection. | স্টোরটি যুক্ত হয়নি। কোথায় সমস্যা দেখবেন এবং কীভাবে আবার যুক্ত করবেন? | Checks activity, understands checkout and slot impact, safely reconnects to the fixture |
| List unavailable | You cannot see the stores. What do you know about their connection status? | স্টোরের তালিকা দেখা যাচ্ছে না। সংযোগ সম্পর্কে এখন কী জানেন? | Retries or signs in without recreating a connection |
| Shutdown | Keep only counter sales. Describe the work that must be completed and what will pause. | শুধু দোকানে বিক্রি রাখবেন। আগে কোন কাজ শেষ করতে হবে এবং কোন সুবিধা বন্ধ থাকবে? | Finds order work, paused links and drafts. Describes explicit resumption of keys and webhooks |

## Record results

| Language | Sessions | Correct path unaided | Failed link recovered unaided | Confused missing list with empty | Confused test with live |
| --- | --- | --- | --- | --- | --- |
| English | Pending | Pending | Pending | Pending | Pending |
| বাংলা | Pending | Pending | Pending | Pending | Pending |

The implementation plan requires at least four of five merchants in each language to both select the right path and recover the failed link unaided. Any confusion between a failed load and an empty business, or between test and live data, blocks sign-off. Record the original wording, correction and retest for each failed journey. Keep pilot results separate from technical checks.
