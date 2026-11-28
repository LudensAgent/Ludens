export const blockName = (state: string) =>
  state.replace(/^minecraft:/, "").split("[")[0] ?? state;
export const isAir = (state: string) =>
  /^(air|cave_air|void_air)$/.test(blockName(state));
export const isWater = (state: string) =>
  /^(water|bubble_column)$/.test(blockName(state));

export function blockColor(state: string): number {
  const name = blockName(state);
  if (isWater(state)) return 0x398aa6;
  if (/lava/.test(name)) return 0xe87534;
  if (/diamond/.test(name)) return 0x64bfc3;
  if (/emerald/.test(name)) return 0x4b9b70;
  if (/gold/.test(name)) return 0xc7a74a;
  if (/copper/.test(name)) return 0xaf7757;
  if (/redstone/.test(name)) return 0xac4b49;
  if (/lapis/.test(name)) return 0x496992;
  if (/iron_ore/.test(name)) return 0x9e8e7e;
  if (/coal_ore/.test(name)) return 0x5c6260;
  if (/leaves|grass_block|moss/.test(name)) return 0x658c4c;
  if (/grass|fern|sapling|vine|wheat|carrot|potato|sugar_cane/.test(name)) {
    return 0x83a658;
  }
  if (/flower|poppy|tulip|dandelion/.test(name)) return 0xcba57c;
  if (/dirt_path/.test(name)) return 0xb29c6c;
  if (/dirt|mud|farmland|podzol/.test(name)) return 0x8d7054;
  if (/sandstone|sand/.test(name)) return 0xd2c18f;
  if (/gravel/.test(name)) return 0x939087;
  if (/snow|quartz|calcite/.test(name)) return 0xd6d8ce;
  if (/ice|glass/.test(name)) return 0x9ccacb;
  if (/planks|chest|barrel|crafting|fence|log|wood/.test(name)) return 0xa38252;
  if (/torch|lantern/.test(name)) return 0xe7b656;
  if (/brick|terracotta/.test(name)) return 0xa27765;
  if (/deepslate|bedrock|obsidian/.test(name)) return 0x4d5557;
  if (/granite/.test(name)) return 0x9e7c6b;
  if (/diorite/.test(name)) return 0xb5b7a7;
  if (/stone|andesite|tuff|furnace/.test(name)) return 0x828b82;
  return 0x9ba99b;
}
