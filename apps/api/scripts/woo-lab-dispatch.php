<?php
// Local CLI bridge. The process is never exposed as a web endpoint.
if (PHP_SAPI!=='cli' || basename(getcwd())!=='wordpress' ||
    !str_contains(file_get_contents('wp-config.php'),"define('EZPOS_WOO_FIXTURE',true);")) exit(1);
define('REST_REQUEST', true);
require 'wp-config.php';
if (!defined('EZPOS_WOO_FIXTURE') || DB_NAME!=='ezpos_woo_test' || !defined('WC_VERSION')
    || DB_ENGINE!=='sqlite' || !WP_HTTP_BLOCK_EXTERNAL) exit(2);
wp_set_current_user(get_user_by('login','demo_owner')->ID);
add_filter('pre_http_request',fn()=>new WP_Error('offline'),PHP_INT_MAX);
$input=json_decode(stream_get_contents(STDIN),true,512,JSON_THROW_ON_ERROR);
$url=parse_url($input['path']);
if(!preg_match('~^/(products|orders|data)(/[a-z0-9_-]+)*$~D',$url['path'])) exit(3);
$request=new WP_REST_Request($input['method'],'/wc/v3'.$url['path']);
parse_str($url['query']??'', $query);
$request->set_query_params($query);
if (isset($input['payload'])) {
    $request->set_header('Content-Type','application/json');
    $request->set_body(json_encode($input['payload'],JSON_THROW_ON_ERROR));
}
$response=rest_do_request($request);
echo wp_json_encode(['status'=>$response->get_status(),'body'=>$response->get_data()]);
