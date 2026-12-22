# Inloggen met een ID Wallet via VerID

Er zijn twee varianten, elk met een eigen feature flag: de redirect-flow (`useYiviVerId`, hieronder) en de [embedded flow](#inloggen-met-id-wallet-via-verid-embedded) (`useVerIdEmbedded`).

Als `USE_YIVI_VERID=true` en de VeridAuthenticationClient inclusief configuratie correct is, loopt de ID Wallet-login via VerID. Dit is een OAuth authorization code flow met PKCE (S256). De library `@ver-id/node-client` genereert zelf de `state` en de `code_verifier` en bewaart de verifier in de VERID_CACHE_TABLE, zodat de login- en auth-lambda hem allebei kunnen gebruiken.

Cold start login/auth lambda: verIdAuthenticatorFromEnv() bouwt de client (issuer, clientId, secret uit Secrets Manager, redirectUri, DynamoDBCacheManager TTL 600s). Mislukt dit, dan wordt de ID Wallet-login verborgen; DigiD en eHerkenning blijven werken.

```mermaid
sequenceDiagram
  autonumber
  actor U as Browser
  participant L as /login
  participant A as /auth
  participant VC as VerID cache
  participant S as Sessies
  participant V as VerID

  U->>L: Inloggen met ID Wallet
  L->>V: Intent met code_challenge
  L->>VC: Bewaar verifier onder state
  L->>S: Sessie met state
  L-->>U: Redirect naar VerID
  U->>V: BSN delen met wallet-app (bijv. Yivi)
  V-->>U: Redirect naar /auth met code
  U->>A: code + state
  A->>S: Check state
  A->>VC: Haal verifier op
  A->>V: Wissel code in
  V-->>A: Token met BSN
  A->>S: Ingelogde sessie
  A-->>U: Redirect naar /
```

## Waar de flow kan stoppen

| Stap | Situatie | Resultaat |
|------|----------|-----------|
| Opstart | Flag uit of VerID-client niet op te zetten | Inloggen met ID Wallet verborgen |
| /login | `method=IDWallet` terwijl ID Wallet uit staat of VerID niet beschikbaar is | 302 naar `/login` |
| /login | `method=yivi` (oude naam) | 302 naar `/login` |
| /login | `createSession` faalt (intent geweigerd, VerID onbereikbaar) | 503-foutpagina, niets gecached |
| /auth | `?error=` in de callback (geannuleerd) | 302 naar `/login` |
| /auth | Geen sessiecookie / sessie niet gevonden | 302 naar `/login` |
| /auth | Callback state ≠ sessie state | 302 naar `/login` |
| /auth | Geen verifier voor de state (na 10 min verlopen of al gebruikt) | 302 naar `/login` |
| /auth | Token niet in openid-formaat of nin is geen `NL_BSN` | 302 naar `/login` |
| /auth | Opslaan van de ingelogde sessie faalt | 500 |

## Code

- `src/shared/VerIdFromEnv.ts`: bouwt de client uit de environment, met de DynamoDB-cache voor de verifier
- `src/shared/VerIdAuthenticator.ts`: `start()` en `finish()`, state-check en BSN uit het token
- `src/app/login/loginMethods.ts`: `loginMethods()` (de `IDWallet`-methode)
- `src/app/login/loginRequestHandler.ts`: `startLogin()`
- `src/app/auth/AuthRequestHandler.ts`: keuze op `provider` en `userFromVerIdLogin()`
- `@ver-id/core`: `openSession()` / `finishWithCode()`; de verifier komt uit `oauth4webapi`

# Inloggen met ID Wallet via VerID embedded

Als `USE_VERID_EMBEDDED=true` (flag `useVerIdEmbedded`, alleen op development aan) draait de ID Wallet-login in een Ver.iD-kaart op de loginpagina zelf, zonder redirect. Dit is een aparte flow in Ver.iD Studio, met eigen client id, client secret en webhook secret. De issuer-URI en de scope komen uit dezelfde `/cdk/mijn-nijmegen/verid/*`-parameters als de redirect-flow. Beide flags kunnen tegelijk aan staan.

De sessie wordt gestart bij de klik, niet bij het renderen van `/login`. De `state` wordt in de sessie bewaard. De browser krijgt de `sessionContext`; de SDK codeert de state daarin (ondoorzichtig) en de browserclient zet hem op het host-element, dus de state is niet geheim. Dat levert niets op: de poll werkt op de sessiecookie en de webhook is HMAC-getekend. `POST /login/verid/session` accepteert alleen een `Origin` uit `VERID_EMBEDDED_ALLOWED_ORIGINS` (de portaaldomeinen), anders 403. De uitkomst komt niet via de browser maar via een webhook van Ver.iD naar `https://<subdomein>.nijmegen.nl/verid/webhook` (via CloudFront en WAF). De webhook-lambda controleert de HMAC-handtekening, haalt de BSN uit het token en bewaart het resultaat in de VERID_CACHE_TABLE. De browser pollt `/login/verid/status` met de sessiecookie en wordt pas ingelogd als het resultaat er is. Na de eerste claim (`claimedAt`) kan dezelfde browsersessie het resultaat nog 60 s opnieuw claimen, voor als het antwoord op de poll verloren gaat. De BSN blijft daarom in het record staan tot het verloopt (600 s na de webhook).

Cold start login/auth/webhook lambda: `verIdEmbeddedAuthenticatorFromEnv()` geeft `undefined` terug. Met de flag uit gebeurt dat stil; een error wordt alleen gelogd als `testNin` niet is toegestaan of de setup mislukt. De andere loginmethodes blijven dan gewoon werken. `@ver-id/embedded-node-client` wordt pas na de flagcheck geladen.

```mermaid
sequenceDiagram
  autonumber
  actor U as Browser
  participant L as /login/verid/session
  participant V as VerID
  participant W as /verid/webhook
  participant R as VerID cache
  participant A as /login/verid/status
  participant S as Sessies

  U->>L: Klik op Inloggen met ID Wallet (POST)
  L->>V: createSession (intent met code_challenge)
  L->>R: Bewaar verifier onder state
  L->>S: Sessie met state
  L-->>U: sessionContext + cookie
  U->>V: Laad kaart (loader + iframe), deel BSN
  V->>W: Webhook met code + state (via CloudFront en WAF)
  W->>W: Controleer HMAC
  W->>R: Haal verifier op
  W->>V: Wissel code in
  V-->>W: Token met BSN
  W->>R: Bewaar resultaat (completed met BSN, of failed)
  W-->>V: 204
  V-->>U: onComplete
  loop Max 30 x 1 s
    U->>A: Poll met sessiecookie
    A->>S: Haal state op
    A->>R: Claim resultaat (tot 60 s na de eerste claim)
    A-->>U: pending zolang er geen resultaat is
  end
  A->>S: Ingelogde sessie
  A-->>U: completed + redirect /
  U->>U: Naar /
```

## Waar de flow kan stoppen

| Stap | Situatie | Resultaat |
|------|----------|-----------|
| Opstart | Flag uit of setup mislukt | Geen authenticator: sessie-route geeft 404, webhook 404, knop volgt de href |
| Browser | Loader geblokkeerd (CSP) of onbereikbaar (`loader_unavailable`) | Browser volgt de `href` (`/login?method=IDWallet`): de redirect-flow als die aan staat |
| Browser | `mount` gooit (loader niet op ver.id / ongeldige context) | Opruimen en de browser volgt de `href` |
| Browser | Geen JS of netwerkfout bij `/login/verid/session` | Zelfde fallback naar de `href` |
| /login/verid/session | Ver.iD `createSession` faalt | 503, fouttekst bij de knop |
| /login/verid/session | POST van een andere origin (of zonder `Origin`) | 403 `{ error: 'forbidden' }`, geen sessie |
| /login/verid/session | Al ingelogd | `{ redirect: '/' }` |
| Webhook | Ongeldige handtekening (`InvalidAssertionError`, `AuthorizationResponseError`) | 401, niets bewaard. Bij 5 of meer ongeldige handtekeningen in 15 minuten gaat een alarm af (waarschijnlijk een verkeerd webhook secret) |
| Webhook | Onbekend eventtype | 204, genegeerd |
| Webhook | Komt vóór `onComplete` in de browser | Resultaat staat klaar, eerste poll geeft direct `completed` |
| Webhook | Komt na `onComplete` | Poll geeft `pending` tot het resultaat er is (30 x 1 s) |
| Webhook | Ver.iD levert opnieuw na een eindresultaat | 204, bestaand resultaat wordt niet overschreven |
| Webhook | Tijdelijke fout bij inwisselen (`SessionFinishError`, geen resultaat) | 500, niets bewaard: Ver.iD probeert het opnieuw |
| Webhook | Opslaan van het resultaat faalt na de token-uitwisseling | Retries van Ver.iD eindigen in 500; de gebruiker ziet de foutmelding na de poll van 30 s |
| Webhook | Token zonder bruikbare BSN (verkeerde claim, `testNin` op prod, geen `NL_BSN`) of niet-openid-formaat | Opgeslagen als `failed`, 204 (geen retry), poll geeft `failed` |
| Webhook | WAF blokkeert de webhook | Resultaat komt nooit: poll blijft `pending`, na 30 pogingen toont de browser de foutmelding |
| Status | Geen cookie, sessie niet van `verid-embedded` of authenticator ontbreekt | `{ status: 'failed' }` |
| Status | Nieuwe claim binnen 60 s met dezelfde sessiecookie (antwoord op de poll verloren, tweede tab) | Opnieuw `completed`, ingelogde sessie |
| Status | Nieuwe claim na die 60 s (replay) | `failed` (`already_used`), geen sessie |
| Status | Sessie is al ingelogd (cookie kwam aan, antwoord niet) | `completed` + redirect `/`, zonder claim |
| Status | Resultaat `failed` | `{ status: 'failed' }`, foutmelding, knop weer actief |
| Status | Claimen of opslaan van de ingelogde sessie faalt | 500, de browser probeert het opnieuw; na 3 serverfouten de foutmelding |
| Browser | Netwerkfout tijdens het pollen | Telt als een poging, de browser pollt door (max 30) |
| Browser | Gebruiker annuleert de kaart | Kaart verdwijnt, opnieuw klikken werkt |
| Browser | Gebruiker sluit de drawer op een telefoon (geen annulering) | Opnieuw klikken opent dezelfde kaart weer (`open()`), zonder nieuwe sessie |
| Browser | Fout in de kaart (anders dan `loader_unavailable`) | Kaart toont de fout en blijft staan; opnieuw klikken vervangt hem door een kaart met een nieuwe sessie |

## Inrichting

Ver.iD Studio (handmatig):

- Maak een embedded authentication flow aan met de scope uit `/cdk/mijn-nijmegen/verid/scope`.
- Registreer de webhook-URL `https://<subdomein>.nijmegen.nl/verid/webhook` (ook de output `VerIdEmbeddedWebhookUrl`).
- Zet de toegestane embed-origins: de portaaldomeinen van deze omgeving (`Statics.subDomain` en `cspSubDomain`).

SSM / Secrets Manager (`src/statics.ts`):

- `/cdk/mijn-nijmegen/verid-embedded/client-id` (`_VerIdEmbeddedClientId`)
- `/cdk/mijn-nijmegen/verid-embedded/clientsecret` (`_VerIdEmbeddedClientSecret`)
- `/cdk/mijn-nijmegen/verid-embedded/webhook-secret` (`_VerIdEmbeddedWebhookSecret`)
- Hergebruikt: `/cdk/mijn-nijmegen/verid/issuer-uri` en `/cdk/mijn-nijmegen/verid/scope`

Infrastructuur, alleen met de flag aan:

- CloudFront: behavior voor `/verid/webhook` met alle viewer-headers doorgestuurd (anders valt de HMAC-header weg), geen cache, alle methodes, alleen HTTPS (`src/CloudfrontStack.ts`).
- WAF: Bot Control beoordeelt `POST /verid/webhook` niet (scope-down), want Ver.iD is geen browser. Rate limiting, IP-reputatie en de common rule set gelden nog wel (`src/WafStack.ts`).
- CSP: `https://*.ver.id` in `script-src` en `frame-src`, dus alleen op development.
- De HMAC-controle in `finishSession` blijft de authenticatie van de webhook.

## Code

- `src/shared/VerIdEmbeddedFromEnv.ts`: bouwt client, cache en resultaatopslag uit de environment (lazy import van de SDK)
- `src/shared/VerIdEmbeddedAuthenticator.ts`: `start()`, `handleWebhook()` en `claim()`, BSN uit het token
- `src/shared/VerIdEmbeddedResultStore.ts`: `save()`, `exists()` en `claim()` in DynamoDB
- `src/app/veridwebhook/veridWebhook.lambda.ts`: de webhook-lambda
- `src/app/login/loginRequestHandler.ts`: route `veridSession`, `startEmbeddedSession()`
- `src/app/auth/AuthRequestHandler.ts`: `handleVerIdEmbeddedStatus()`
- `src/app/static-resources/client/verid-embedded.ts`: kaart mounten, pollen en fallback
- `src/ApiStack.ts`, `src/CloudfrontStack.ts`, `src/WafStack.ts`, `src/statics.ts`: infra en configuratie
