# CastleMap MCP server

[![CastleMap MCP server](https://glama.ai/mcp/servers/Flightmussy/castlemap-mcp/badges/score.svg)](https://glama.ai/mcp/servers/Flightmussy/castlemap-mcp)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-flightmussy-castlemap-mcp-a128ec46/badge.svg)](https://www.tensorblock.co/mcp/servers/github-flightmussy-castlemap-mcp-a128ec46)


A [Model Context Protocol](https://modelcontextprotocol.io) server for
[CastleMap](https://thecastlemap.com) (written Castle Map and Castlemap before
December 2026): castles, fortresses, palaces and ruins of the world, with
coordinates, founding dates, categories, a fame ranking and links to each
landmark's page and Wikipedia article. The counts move with every release;
`get_statistics` reports the current ones.

It is already running. Point a client at the hosted endpoint; there is no
install, no signup and no API key:

```
https://thecastlemap.com/mcp
```

Streamable HTTP, stateless, POST-only (a `GET` returning 405 is correct).
Protocol revisions `2025-06-18`, `2025-03-26` and `2024-11-05` are accepted.
Every tool is annotated as read only (`readOnlyHint` true, `destructiveHint`
false, `openWorldHint` false).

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
| `get_castle` | The full record of one landmark, by slug or exact name |
| `castles_near` | Landmarks within a radius of a coordinate, nearest first (geocode the place first) |
| `top_castles` | The most famous landmarks, worldwide or in one country |
| `list_countries` | Every country on the map, with its count |
| `get_statistics` | Live totals: by type, by country, by century, the oldest, the extremes |
| `random_castle` | One landmark at random |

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
Node 18 or newer and the atlas file, which is public:

```sh
curl -o castles.geojson https://thecastlemap.com/castles.geojson
CASTLES_GEOJSON=./castles.geojson PORT=8891 node server.mjs
```

It binds `127.0.0.1:8891` by default; `HOST`, `PORT` and `CASTLES_GEOJSON`
override that. The file is read again when it changes (checked at most once a
minute), so new data needs no restart. With `--stdio` the same server speaks
over standard input and output instead of HTTP.

`castlemap-mcp.service` is the systemd unit used in production: bound to the
loopback address, `DynamicUser`, `ProtectSystem=strict`, with nginx ending TLS
in front. Set `ExecStart` to your own node path and `ReadOnlyPaths` and
`CASTLES_GEOJSON` to where the data lives. The `Dockerfile` builds an image
with the public atlas file inside.

## Provenance

Built by [Mr. Flightmussy](https://studioflightmussy.com) with AI assistance:
the concept, direction and review are mine; much of the implementation was
written with Claude. The data is not generated: it comes from Wikidata, and
every record names its Wikidata item.

## Licence

Code: MIT (see `LICENSE`). Data: CC0. Photographs and Wikipedia articles are
linked, not bundled, and stay under their own licences.
