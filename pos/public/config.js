// Runtime configuration for the ezPos POS SPA (multi-terminal Phase 2).
// CLOUD deployments: leave as-is. LAN deployments: edit apiUrl to the
// local server, e.g. window.ezposConfig = { apiUrl: "/api", storeMode: true };
// This file is served same-origin and loaded before the app bundle, so a
// LAN server works without rebuilding the frontend.
// checkoutMode accepts "compare" (default), "legacy" or "shared".
// Existing pending operations always use their saved version and destination.
window.ezposConfig = window.ezposConfig || {};
