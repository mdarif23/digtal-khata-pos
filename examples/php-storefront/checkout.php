<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') exit;
$base = rtrim((string)getenv('EZPOS_API_URL'), '/');
$key = (string)getenv('EZPOS_SECRET_KEY');
if (!preg_match('~^(?:https://[a-z0-9.-]+|http://(?:127\.0\.0\.1|localhost))(?::\d+)?$~iD', $base)
    || !preg_match('/^ezpos_sk_[a-f0-9]{48}$/D', $key)) {
    fwrite(STDERR, "Set EZPOS_API_URL and a sandbox EZPOS_SECRET_KEY.\n");
    exit(1);
}
$laravel = in_array('--laravel', $argv, true);
if ($laravel) {
    require __DIR__.'/vendor/autoload.php';
    $app = new Illuminate\Container\Container();
    $app->singleton(Illuminate\Http\Client\Factory::class);
    Illuminate\Support\Facades\Facade::setFacadeApplication($app);
}

function requestSample(string $path, ?array $body=null, ?string $ref=null): array {
    global $base, $key, $laravel;
    $url = $base.'/api/v2/storefront/'.$path;
    $headers = ['X-Ezpos-Environment' => 'sandbox', 'Content-Type' => 'application/json'];
    if ($ref !== null) $headers['Idempotency-Key'] = $ref;
    if ($laravel) {
        $http = Illuminate\Support\Facades\Http::withToken($key)->withHeaders($headers)
            ->timeout(15)->withoutRedirecting();
        $response = $body === null ? $http->get($url) : $http->post($url, $body);
        $raw = $response->body();
        $status = $response->status();
    } else {
        $ch = curl_init($url);
        $lines = ['Authorization: Bearer '.$key];
        foreach ($headers as $name => $value) $lines[] = $name.': '.$value;
        curl_setopt_array($ch, [
            CURLOPT_HTTPHEADER => $lines, CURLOPT_TIMEOUT => 15, CURLOPT_RETURNTRANSFER => true,
        ]);
        if ($body !== null) curl_setopt($ch, CURLOPT_POSTFIELDS, json_encode($body, JSON_THROW_ON_ERROR));
        $raw = curl_exec($ch);
        $status = curl_getinfo($ch, CURLINFO_HTTP_CODE);
    }
    if ($status < 200 || $status >= 300 || $raw === false) throw new RuntimeException("HTTP $status");
    $sample = json_decode($raw, true, 512, JSON_THROW_ON_ERROR);
    if (($sample['sandbox'] ?? false) !== true) throw new RuntimeException("Expected sandbox");
    return $sample['data'] ?? $sample;
}

try {
    $item = requestSample('products')['products'][0];
    echo $item['name']." · ".$item['variants'][0]['available']." available\n";
    $cart = ['lines'=>[['variantId'=>1, 'quantity'=>1]], 'customer'=>['name'=>'Demo buyer'], 'paymentMethod'=>'cod'];
    $price = requestSample('quote', $cart);
    echo 'Cash on delivery · BDT '.$price['total']." · No charge\n";
    if (!in_array('--confirm-sample', $argv, true)) exit(0);
    // Fixed sample cart. Reuse this reference for retries of this one checkout.
    $ref = $laravel ? 'laravel-sample-001' : 'php-sample-001';
    $cart += ['quoteToken'=>$price['quoteToken'], 'reviewedTotal'=>$price['total']];
    $order = requestSample('orders', $cart, $ref);
    $tracking = requestSample('orders/'.$order['orderId']);
    echo $tracking['invoiceNumber'].' · '.$tracking['status'].' · '.$tracking['paymentStatus'].
        ($order['duplicated'] ? " · replay" : " · created")."\n";
} catch (Throwable $error) {
    fwrite(STDERR, "Sample request failed. Check sandbox access, available stock and API connectivity.\n");
    exit(1);
}
