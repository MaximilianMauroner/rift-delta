# DPS source and evidence

rift-delta combines the LoL Esports Power Index and former dps.lol project, both by Maximilian Mauroner. `tools/dev/dps-import.json` preserves original paths and source hashes. The old dps.lol GitHub repository has been deleted. Its links remain historical identifiers.

The offline build evaluator estimates combat damage from patch-pinned, independently implemented formulas. Expected critical strikes do not establish a kill probability. Fixtures, manual targets and synthetic tests do not prove live behavior. Data Dragon provides names, stats, recipes and tooltips, but incomplete combat mechanics. Validate mechanics independently against retained evidence for a named patch.

Original references:

- [Data Dragon 16.18.1](https://ddragon.leagueoflegends.com/cdn/16.18.1/data/en_US/)
- [CommunityDragon 16.18 Yunara data](https://raw.communitydragon.org/16.18/game/data/characters/yunara/yunara.bin.json)
- [League Wiki Yunara page](https://wiki.leagueoflegends.com/en-us/Yunara)

Riot Games owns the game assets and trademarks and does not endorse this project. The Inter font is distributed under the [SIL Open Font License](../public/licenses/inter-OFL.txt).
