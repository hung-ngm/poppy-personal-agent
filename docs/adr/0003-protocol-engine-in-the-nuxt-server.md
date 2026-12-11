# The protocol engine lives in the Nuxt server

Poppy needs public routes, private keys, tables, and signed outbound calls. Eve receives only `/eve/v1/*`, so the public routes must be Nitro routes. The whole engine lives in the Nuxt server under `server/utils/poppy/`, and Eve tools reach it over `/api/internal/poppy/*`, the same pattern the other agent tools use. Private keys and tokens stay out of the process that handles model output.

## Considered options

We rejected an engine inside the agent bundle with Nitro importing shared code for the public routes. That layout saves one HTTP hop on every Company call, but it puts key material next to model output and splits the engine across two services.

## Consequences

Every Company call costs one extra hop from the Eve service to the Nuxt service. Eve keeps the durable waits, so a long wait must not hold an internal request open.
