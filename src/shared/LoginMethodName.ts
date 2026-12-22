/**
 * The names of the login methods. Used in `/login?method=<name>`, as the logo file
 * (`static/images/<name>.svg`) and stored as `method` in the session.
 *
 * Changing a value breaks old links and bookmarks to `/login?method=`, and needs a renamed logo.
 */
export const LoginMethodName = {
  IDWallet: 'IDWallet',
  WalletGemachtigd: 'walletGemachtigd',
  DigidMachtigen: 'digidMachtigen',
  Digid: 'digid',
  EHerkenning: 'eherkenning',
} as const;

export type LoginMethodName = typeof LoginMethodName[keyof typeof LoginMethodName];
