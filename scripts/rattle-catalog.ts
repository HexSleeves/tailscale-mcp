import { connectClient } from "../src/__test__/mcp/connect-client.js";

export async function catalogJson() {
  const { client, close } = await connectClient();
  try {
    const catalog = {
      server: client.getServerVersion(),
      tools: await client.listTools(),
      resources: await client.listResources(),
      templates: await client.listResourceTemplates(),
      prompts: await client.listPrompts(),
    };
    return JSON.stringify(catalog, null, 2);
  } finally {
    await close();
  }
}

if (import.meta.main) {
  await Bun.write(
    new URL("../rattle/src/catalog.json", import.meta.url),
    `${await catalogJson()}\n`,
  );
}
