# Time entries

<!-- atlas: modules/timesheets-project-task-domain-gating -->
Resolve the intended project, task and employee using the installed fields and
selection constraints; do not infer a valid combination from separate matches.
Inspect existing entries for the requested work before creating another.

For an authorized entry, supply the user's explicit hours, date and description
through the discovered schema. Read back those values and their associations.

<!-- atlas: modules/timesheets-cost-amount-computed-from-employee -->
Inspect how this installation derives cost amounts before considering an amount
edit; do not replace an installed computation with a guessed rate.
