# Contributing

This is the source of the CastleMap MCP server that answers at https://thecastlemap.com/mcp. Issues and pull requests are welcome.

## Before you open an issue

* A wrong or missing castle is a question about the data, not the server. The data comes from Wikidata, and the fix belongs there; the dataset's guide has the steps: https://github.com/Flightmussy/castlemap-dataset/blob/main/CONTRIBUTING.md
* For a problem with the server, please name the client you used, the tool you called with its arguments, and what came back.

## Pull requests

* Tool descriptions state plain facts: what a tool takes, what it returns, what the data holds. No instructions to the model and no names of other tools; guidance belongs in the server's instructions.
* Tool names and arguments stay as they are: clients and apps built on the endpoint depend on them. A field may be added to an answer, never renamed or removed.
* The server has no dependencies and should keep none.
* Run `node selftest.mjs /path/to/castles.geojson` and say that it passed. A change of behaviour comes with a check for it there.
