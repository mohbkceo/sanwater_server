# logixserver
# logixserver
# sanwater_server


### Bundled NOEST shipping catalog (December 2026)

No carrier account, external API, or credentials required. The backend installs the bundled shipping catalog once on startup, replacing the previous shipping configuration and incrementing its revision; subsequent restarts preserve manual edits. The admin can still adjust prices and availability or import/export CSV. The 58-wilaya mapping includes 1,541 administrative communes, coded using ONS identifiers (not carrier postal identifiers). Public seller reference rates are from https://cosmeticstoredz.com/tarifs-de-livraison-noest-express/ (not negotiated or guaranteed); 50 and 54 have no published rate and are disabled. Home delivery coverage is assumed for communes in rated wilayas and must be confirmed before dispatch. Pickup is enabled only where a published office could be matched to a commune; office addresses are not included. Directory: https://noest-dz.com/tracking. 113 of 114 published offices included; 25B (Ali Mendjeli) omitted because its administrative commune could not be determined unambiguously. Commune source: https://github.com/syscli/algeria (MIT; see src/data/communes-LICENSE.txt), source blob 767c10fd637eed09840cf54d11a1b91c555fcd6f. The data uses the 58-wilaya mapping rather than the newer 69-wilaya administrative mapping for consistency with the tariff table.
