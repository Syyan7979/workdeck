// G1: single-user authentication — argon2 password verification (initial
// password from first-run only), session cookies Secure/HttpOnly/SameSite=Lax,
// CSRF protection and strict Origin checks on WebSocket/API mutations. Not
// implemented in G0; this module intentionally exports nothing yet.
