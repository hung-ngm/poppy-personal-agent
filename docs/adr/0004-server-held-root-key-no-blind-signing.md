# Server-held root key, no blind signing in v1

Poppy 1.0 says a Personal Agent SHOULD sign client assertions and delegations blindly, with the User's device writing and blinding each JWT. Our app users reach the Eve agent through Slack and SMS, where no device of theirs can do that work. In v1 the server holds the ES256 root key in a sensitive Vercel environment variable, and the server can see which Companies each User works with.

## Consequences

All root-key signing goes through one signer interface. A managed key service or blind signing can replace the environment variable later without a change to callers. Blind signing produces PS384 signatures, so adopting it also adds an RSA key to the published key set.
