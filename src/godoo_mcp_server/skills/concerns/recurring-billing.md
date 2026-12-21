# Recurring billing

<!-- atlas: modules/contracts-recurring-billing-models -->
Discover the installed contract models, fields and permitted records; do not
assume an OCA addon or recurring operation is present.

<!-- atlas: base/search-active-domain-override -->
When archived data matters, inspect the active field and use a deliberate domain
and context for that query. Check their interaction on this target rather than
assuming every archived record was included.

<!-- atlas: modules/contracts-price-per-billing-cycle-not-monthly -->
Inspect billing frequency, applicable dates and the installed price semantics
before interpreting an amount or authorizing billing. Do not substitute a monthly
estimate for the configured cycle. Obtain a trusted signature for any billing
method and read back the affected contract and generated records afterward.
