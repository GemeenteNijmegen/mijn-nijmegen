/**
 * Who finishes a login. Stored as `provider` in the (not yet logged-in) session when the login
 * starts, read by the auth lambda to pick the right finish, and logged as the `provider` field.
 * Logins without one (DigiD, eHerkenning via Signicat) are finished by OpenID Connect.
 *
 * The values are stored in DynamoDB: changing one breaks logins that are in progress during a deploy.
 */
export const Provider = {
  VerId: 'verid',
  VerIdEmbedded: 'verid-embedded',
} as const;

export type Provider = typeof Provider[keyof typeof Provider];
