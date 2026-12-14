# logixserver
# logixserver
# sanwater_server


### NOEST shipping data synchronization

Set `NOEST_API_TOKEN` in the backend deployment environment (never in the frontend or Git). Use Products → Edit Shipping Prices → Preview NOEST sync, review the counts and warnings, then apply. This replaces existing commune overrides and office lists for active carrier wilayas and disables legacy wilayas absent from the carrier list. Export the existing CSV first if manual overrides must be retained. Rates are the merchant API amounts as returned, without automatic tax adjustments. Commune codes are NOEST postal codes, not ONS identifiers; offices use the native station code. Unmatched offices are omitted and reported. Failed reads do not write to MongoDB. The GET preview is admin-only; the existing revision-checked bulk save performs the actual write.
