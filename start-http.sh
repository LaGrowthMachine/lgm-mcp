#!/bin/sh
# Lance le serveur HTTP avec un tas V8 dimensionné sur la limite mémoire du conteneur.
# Node connaît cette limite, mais son plafond de tas par défaut n'en découle pas : à 256 Mi il
# vaut 259 Mo, plus que le conteneur, donc le noyau tue le processus (OOMKilled) avant que V8
# n'ait de raison de ramasser ; à 1 Gi il vaut 524 Mo et laisse la moitié de la mémoire inutilisée.

if [ -f /sys/fs/cgroup/memory.max ]; then
  LIMIT=$(cat /sys/fs/cgroup/memory.max)                      # cgroup v2
elif [ -f /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then
  LIMIT=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes)    # cgroup v1
else
  LIMIT=max
fi

# Pas de limite (conteneur ou hôte illimité) : 2 Go par défaut.
if [ "$LIMIT" = "max" ] || [ "$LIMIT" -ge 9223372036854771712 ]; then
  LIMIT=2147483648
fi

LIMIT_MB=$((LIMIT / 1024 / 1024))
# 80 % pour le tas, le reste du processus (code natif, buffers, pile) vit hors du tas.
MAX_OLD_SPACE_SIZE=$((LIMIT_MB * 80 / 100))

echo "Memory limit: ${LIMIT_MB} MB, Node heap: ${MAX_OLD_SPACE_SIZE} MB"
exec node --max-old-space-size="$MAX_OLD_SPACE_SIZE" dist/index.js
