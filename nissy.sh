#!/bin/sh
# If memory runs out, the solver is stopped rather than the whole website.
echo 1000 > /proc/self/oom_score_adj 2>/dev/null
exec /app/nissy-bin "$@"
