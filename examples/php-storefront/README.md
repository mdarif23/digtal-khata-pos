# PHP and Laravel sample checkout

From a terminal in this folder set EZPOS_API_URL to the API origin and EZPOS_SECRET_KEY to a server-only **sandbox** key with product read and order read/write access. Use HTTPS or a local backend such as http://127.0.0.1:3000. Never commit credentials.

With PHP 8.3+ and cURL run `php checkout.php` to preview a notebook and get a fresh price. To place and track a fictional cash-on-delivery order run `php checkout.php --confirm-sample`. Repeat to see a replay.

For the Laravel HTTP client run `composer install` and add `--laravel` to either command. This CLI example uses the standalone Illuminate components. In an existing Laravel app use the application's configured HTTP facade and keep keys in server configuration. Each client uses its own fixed reference for one identical demo cart. Use a unique, persistent reference per purchase in a real shop. A sandbox reset clears all sample orders for the key.
