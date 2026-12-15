/**
 * Real accounts on the shared dev database that the e2e scripts act as.
 * Tokens are minted locally with JWT_ACCESS_SECRET, so no passwords are needed.
 *
 * What the scripts assume about them (true on 14 Oct 2026):
 *   A      Amit1 Singh — messagesFrom "nobody"; connected to AJ, RAMU, RAHUL, BHAKTI
 *   AJ     Ajeet Singh — connected to A
 *   RAMU   Ramu        — connected to A
 *   RAHUL  Rahul Mehta — connected to A
 *   BHAKTI Bhakti Thorat — connected to A
 *   AMAN   Aman Sharma — NOT connected to A; messagesFrom default (everyone)
 *   RV     Rahul Mehta Verma — not connected to AMAN
 *
 * The seed for these runs: --user A --with AJ,RAMU,RAHUL.
 * If an account's connections change, the scripts that depend on them say so
 * in their output (a 403 / NOT_CONNECTED where a 201 was expected).
 */
export const TEST_USERS = {
  A: '6a8d451e37f8e007838d33b7',
  AJ: '6a8be6bdf1ccd3e78eadcb61',
  RAMU: '6a930c68680d90c53ba272c7',
  RAHUL: '6a9321b7247043e9ca795432',
  BHAKTI: '6a9561d1fc7db52fd8519b1c',
  AMAN: '6a819cd2251c903f73a12155',
  RV: '6a9bb05905b6fd041a733a87',
};
