# Vendored contracts

Copied verbatim from the joy-signal repo, `contracts/v1/`, commit `436b04f`
(branch `feat/phase-1-workspace`). Do not edit here: change the source, then re-copy.

| File                         | sha256                                                           |
| ---------------------------- | ---------------------------------------------------------------- |
| bucketing.golden.json        | b9be4d29d0fdd336b4605ae812094c40d3a5d76ea991056f46cee39a4db997b8 |
| event.schema.json            | c85e8b32ca3f1c2ac380900fe8c2cb67f928731b59c1f96dedb12c7b9b60db78 |
| flags.response.schema.json   | 084d3fd90343d958aa1ee301d48b31504778e6ebe033b07fa6e37ce029dccc0f |
| openapi.json                 | d6a85f209587545ce6ce6773842a6e58e3c4bb7ae6410591927d473a575661b3 |
| summary.response.schema.json | 095f136ee6e8e57b97d9dfbb49a3604836a2c7853454dc038e3b198b4c83fddf |

`admin.openapi.json` is not vendored: the client never talks to the admin API.
