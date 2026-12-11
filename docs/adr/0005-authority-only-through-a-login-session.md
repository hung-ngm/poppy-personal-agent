# The User's authority is exercised only through a login session

Company text and model output can both be steered by a third party, so neither may stand in for the User. Three acts carry the User's authority: adding a Company, Direct Sign-In, and Approval. Each one happens only through an HTTP request that carries a login session, from a page of the web app or a card in web chat that calls the same endpoint. The Eve agent can request these acts on any channel and has no tool that grants them.

## Consequences

An app user on Slack or SMS gets a link to the web app and cannot approve in the thread. Standing instructions, where the agent approves for the User under a rule the User wrote, need their own decision before they are added.
