# Identity pinned to one production origin

The `client_id` is a URL that Companies fetch without following redirects, and Companies tie every sign-in and every Session to it. The identity documents and the OAuth redirect are served only on the identity origin, which one environment variable names. Every other origin returns 404 for those routes, preview deployments included.

## Consequences

Preview and local builds cannot reach real Companies. They talk to the Mock Company only. Moving the identity origin to another domain makes the deployment a new Personal Agent, and every User must sign in again at every Company.
