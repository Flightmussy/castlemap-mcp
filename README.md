# CastleMap MCP server

[![CastleMap MCP server](https://glama.ai/mcp/servers/Flightmussy/castlemap-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Flightmussy/castlemap-mcp)

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-flightmussy-castlemap-mcp-a128ec46/badge.svg)](https://www.tensorblock.co/mcp/servers/github-flightmussy-castlemap-mcp-a128ec46)

[![MCP Badge](https://lobehub.com/badge/mcp/flightmussy-castlemap-mcp)](https://lobehub.com/mcp/flightmussy-castlemap-mcp)

A [Model Context Protocol](https://modelcontextprotocol.io) server for
[CastleMap](https://thecastlemap.com) (written Castle Map and Castlemap before
December 2026): castles, fortresses, palaces and ruins of the world, with
coordinates, founding dates, categories, a fame ranking, a credited photograph
and links to each landmark's page, its Wikipedia article and its Wikidata item.
The counts move with every release; `get_statistics` reports the current ones.

It is already running. Point a client at the hosted endpoint; there is no
install, no signup and no API key:

```
https://thecastlemap.com/mcp
```

Streamable HTTP, stateless, POST-only (a `GET` returning 405 is correct).
Protocol revisions `2025-06-18`, `2025-03-26` and `2024-11-05` are accepted.
Every tool is annotated as read only (`readOnlyHint` true, `destructiveHint`
false, `openWorldHint` false), declares what it returns (`outputSchema`), and
answers with `structuredContent` beside the same object as JSON text.

It is listed in the [official MCP registry](https://registry.modelcontextprotocol.io/v0/servers?search=com.thecastlemap)
as `com.thecastlemap/castles`.

## Client configuration

```json
{
  "mcpServers": {
    "castlemap": {
      "type": "http",
      "url": "https://thecastlemap.com/mcp"
    }
  }
}
```

Claude Code:

```sh
claude mcp add --transport http castlemap https://thecastlemap.com/mcp
```

Gemini CLI (this repository carries a `gemini-extension.json`):

```sh
gemini extensions install https://github.com/Flightmussy/castlemap-mcp
```

## Tools

| Tool | What it does |
| --- | --- |
| `search_castles` | Find landmarks by name, with optional country and category filters |
| `get_castle` | The full record of one landmark, by slug, exact name or Wikidata ID |
| `castles_near` | Landmarks within a radius of a coordinate, nearest first (geocode the place first) |
| `top_castles` | The most famous landmarks, worldwide or in one country |
| `list_countries` | Every country on the map, with its count |
| `get_statistics` | Live totals: by type, by country, by century, the oldest, the extremes |
| `random_castle` | One landmark at random |

A country is given by its English name ("France", "South Korea") or its
ISO 3166-1 alpha-2 code ("FR"). A two letter value is read as a code only.
"UK", "GB" and "United Kingdom" stand for England, Scotland, Wales and Northern
Ireland together, which the atlas counts as four countries (`GB-ENG`, `GB-SCT`,
`GB-WLS`, `GB-NIR`). A country the atlas does not hold is an error, not an
empty list.

## Prompts and resources

Three prompts a user can pick in a client: `famous_castles_of_a_country`,
`castles_near_a_place` and `profile_of_a_castle`.

Four resources a client can attach as context:

| Resource | What it holds |
| --- | --- |
| `castlemap://guide` | The fields of a record, the four categories, the limits of the selection, the licence and the citation |
| `castlemap://statistics` | The headline figures as JSON, computed at the moment of reading |
| `castlemap://countries` | Every country with its ISO code and its number of landmarks |
| `castlemap://categories` | The four kinds of landmark, each with its definition and its count |

## Data

Derived from [Wikidata](https://www.wikidata.org), with readership counts from
Wikipedia and photographs on Wikimedia Commons. The atlas is a selection and
not every castle: a landmark needs exact coordinates, a real photograph and a
Wikipedia article.

The factual records are released as **CC0** and downloadable as GeoJSON and CSV
from [thecastlemap.com/data](https://thecastlemap.com/data/). The same files are on
[GitHub](https://github.com/Flightmussy/castlemap-dataset),
[Hugging Face](https://huggingface.co/datasets/Flightmussy/castles-of-the-world),
[Kaggle](https://www.kaggle.com/datasets/flightmussy/castles-of-the-world)
and [Zenodo](https://doi.org/10.5281/zenodo.21322359) (DOI
`10.5281/zenodo.21322359`, which always resolves to the newest version).

## Running it yourself

`server.mjs` has **zero dependencies**: no SDK, no `node_modules`. It needs
Node 18 or newer and nothing else.

For a client that starts the server itself, over stdio:

```json
{
  "mcpServers": {
    "castlemap": {
      "command": "npx",
      "args": ["-y", "github:Flightmussy/castlemap-mcp", "--stdio"]
    }
  }
}
```

From a clone of this repository:

```sh
git clone https://github.com/Flightmussy/castlemap-mcp
cd castlemap-mcp
node server.mjs --stdio          # stdio, for a client that starts it
node server.mjs --http           # http://127.0.0.1:8891/mcp
```

**The atlas file.** The server reads `castles.geojson`. When no file is named
it fetches the public one from thecastlemap.com at its first start, keeps it in
the system's temp folder and fetches a newer one once that copy is a week old.
A start that can neither find nor fetch a file ends with one sentence that says
so. To use a file of your own, name it:

```sh
curl -o castles.geojson https://thecastlemap.com/castles.geojson
CASTLES_GEOJSON=./castles.geojson node server.mjs --http
```

**The transport.** `--stdio` speaks over standard input and output, `--http`
serves `http://127.0.0.1:8891/mcp`. With neither flag it serves HTTP, and
answers over stdio as well when a program holds its standard input, so a client
that starts plain `node server.mjs` is answered too.

| Variable | What it sets | When omitted |
| --- | --- | --- |
| `CASTLES_GEOJSON` | Path of the atlas file | a copy fetched from the site |
| `CASTLES_GEOJSON_URL` | Where a missing atlas file is fetched from | `https://thecastlemap.com/castles.geojson` |
| `HOST` | Address the HTTP side binds | `127.0.0.1` |
| `PORT` | Port of the HTTP side | `8891` |

A named file is read again when it changes (checked at most once a minute), so
new data needs no restart.

`castlemap-mcp.service` is the systemd unit used in production: bound to the
loopback address, `DynamicUser`, `ProtectSystem=strict`, with nginx ending TLS
in front. Set `ExecStart` to your own node path and `ReadOnlyPaths` and
`CASTLES_GEOJSON` to where the data lives. The `Dockerfile` builds an image
with the public atlas file inside.

`node selftest.mjs /path/to/castles.geojson` starts the server every way a
client or a directory starts it and checks each answer against its declared
output.

## Provenance

Built by [Mr. Flightmussy](https://studioflightmussy.com) with AI assistance:
the concept, direction and review are mine; much of the implementation was
written with Claude. The data is not generated: it comes from Wikidata, and
every record names its Wikidata item.

## Licence

Code: MIT (see `LICENSE`). Data: CC0. Photographs and Wikipedia articles are
linked, not bundled, and stay under their own licences.
