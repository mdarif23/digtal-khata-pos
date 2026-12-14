<?php
// CLI-only bootstrap for a fresh WordPress extraction with the two plugins.
// Never accept a configured site or run an HTTP server in this directory.
if (PHP_SAPI !== 'cli' || ($argv[1]??null) !== '--install-disposable') exit(1);
$root = getcwd();
if (basename($root)!=='wordpress' || file_exists('wp-config.php') || file_exists('../wp-config.php')
    || file_exists('wp-content/db.php') || file_exists('wp-content/database')
    || !file_exists('wp-content/plugins/woocommerce/woocommerce.php')
    || !file_exists('wp-content/plugins/sqlite-database-integration/db.copy')) exit(2);
copy('wp-content/plugins/sqlite-database-integration/db.copy','wp-content/db.php');
$config = <<<'CONFIG'
<?php
if (PHP_SAPI !== 'cli') exit;
define('EZPOS_WOO_FIXTURE',true);
define('DB_NAME','ezpos_woo_test');
define('DB_USER','local');
define('DB_PASSWORD','');
define('DB_HOST','127.0.0.1');
define('DB_CHARSET','utf8mb4');
define('WP_HOME','http://127.0.0.1:56210');
define('WP_SITEURL',WP_HOME);
define('WP_HTTP_BLOCK_EXTERNAL',true);
define('DISABLE_WP_CRON',true);
define('AUTOMATIC_UPDATER_DISABLED',true);
define('DISALLOW_FILE_MODS',true);
define('WP_ENVIRONMENT_TYPE','local');
define('WP_DEBUG',false);
define('ABSPATH',__DIR__.'/');
$table_prefix='ezfixture_';
$_SERVER['HTTP_HOST']='127.0.0.1:56210';
$_SERVER['REQUEST_METHOD']='GET';
$_SERVER['SERVER_PROTOCOL']='HTTP/1.1';
$_SERVER['REQUEST_URI']='/';
function wp_mail(...$args){return true;}
require ABSPATH.'wp-settings.php';
CONFIG;
file_put_contents('wp-config.php',$config);
define('WP_INSTALLING',true);
require 'wp-config.php';
require_once ABSPATH.'wp-admin/includes/upgrade.php';
$installed = wp_install('Demo shop','demo_owner','demo@example.invalid',false,'',bin2hex(random_bytes(24)));
wp_set_current_user($installed['user_id']);
update_option('woocommerce_currency','BDT');
update_option('woocommerce_default_country','BD');
update_option('woocommerce_allow_tracking','no');
update_option('woocommerce_enable_guest_checkout','yes');
update_option('woocommerce_calc_taxes','no');
update_option('woocommerce_custom_orders_table_enabled','no');
update_option('woocommerce_manage_stock','yes');
$result=activate_plugin('woocommerce/woocommerce.php');
if (is_wp_error($result)) throw new Exception($result->get_error_code());
echo "WordPress installed with WooCommerce\n";
