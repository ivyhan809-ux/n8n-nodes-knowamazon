# KnowAmazon community node for n8n

A self-hosted n8n node for Amazon endpoint discovery, parameter validation, data collection and multi-ASIN evidence. It returns JSON with request provenance and an upstream-attempt ledger on each workflow item.

## Install

Install the release tarball in the n8n user folder, then restart n8n so it loads the community node. Use your instance's actual `.n8n` folder. [n8n manual installation](https://docs.n8n.io/integrations/community-nodes/installation/manual-install/)

```sh
mkdir -p "$HOME/.n8n/nodes"
cd "$HOME/.n8n/nodes"
npm install 'https://github.com/ivyhan809-ux/n8n-nodes-knowamazon/releases/download/v0.1.0/n8n-nodes-knowamazon-0.1.0.tgz'
```

Import `demo-workflow.json` and execute it. It returns six separate product, price history and BSR evidence records for two synthetic ASINs. Enable **Include Reverse ASIN Keywords** to add keyword records where the marketplace supports them. The **Catalog**, **Describe**, **Plan** and **Run** actions work independently.

For live use, configure a **KnowAmazon API** credential with your workspace key and set **Max Live Attempts per Node Execution**. The cap is shared across input items in that node execution. The node preflights a full ASIN bundle before any of its data operations run, preserves source records and distinguishes missing evidence from successful responses. Demo makes zero upstream requests. Provider charges follow the provider account. [KnowAmazon authentication](https://knowamazon.com/agents.md#live) · [Price catalog](https://knowamazon.com/prices.json)

## CLI verification

```sh
n8n import:workflow --input=demo-workflow.json
n8n execute --id=KnowAmazonDemo01 --rawOutput
```

The smoke workflow uses the real n8n execution engine. Configure the node in a self-hosted workspace. Availability in n8n Cloud depends on its community-node policies.
