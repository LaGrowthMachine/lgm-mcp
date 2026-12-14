# Chart Helm lgm-mcp-server

Déploie le serveur MCP de ce dépôt : un Deployment et un Service. Le chart ne crée ni Secret ni Ingress, qui appartiennent au provisioning de l'environnement (`infra/app-provisioning/mcp/<env>`).

## Values

| Valeur | Rôle |
|---|---|
| `image.repository`, `image.name`, `image.tag`, `image.pullPolicy` | Image ECR `lgm-customer-mcp`. La CI passe un tag immuable (`pr-<n>` en dev, SHA court en preprod et en prod). |
| `replicas` | Nombre de pods. Le serveur n'a ni état ni session : plusieurs réplicas derrière le Service, sans affinité, du moment qu'ils partagent `LGM_TOKEN_SECRET`. |
| `host` | Hôte public, **obligatoire**. Donne `MCP_BASE_URL` (issuer OAuth et audience des tokens). Aucun environnement n'est le défaut : sans fichier `values-<env>.yaml`, le rendu échoue. |
| `allowedRedirectHosts` | Hôtes de callback OAuth admis (`OAUTH_ALLOWED_REDIRECT_HOSTS` et `OAUTH_KNOWN_REDIRECT_HOSTS`). |
| `secretNames` | Secrets Kubernetes montés par `envFrom`, voir ci-dessous. |
| `nodePool` | Pool dédié (label et taint `dedicated=<pool>`). Vide = pool par défaut. |
| `redeploy` | Changer la valeur force le redémarrage des pods. |
| `service.port` | Port du Service (80), vers le port 3001 du conteneur. |
| `resources` | Requests et limits du conteneur. |

Variables fixées par le chart : `NODE_ENV=production`, `LGM_MCP_TRANSPORT=http`, `PORT=3001`, `LOG_SERVICE=mcp`. Une variable écrite par le chart l'emporte sur la même clé présente dans un Secret.

## Secrets attendus

Trois Secrets, posés par le terraform de l'environnement (ExternalSecrets depuis AWS Secrets Manager, secrets `<env>-mcp`, `<env>-mcp-service`, `<env>-otlp`). Le pod ne démarre pas tant qu'un des trois manque.

| Secret | Clés | Lu par |
|---|---|---|
| `mcp-secrets` | `LGM_TOKEN_SECRET` (32 octets, scelle les enveloppes OAuth), `LGM_TOKEN_SECRET_PREVIOUS` (clés précédentes pour la rotation, vide sinon), `OPENAI_APPS_CHALLENGE_TOKEN` (prod seulement) | le MCP seul |
| `mcp-service` | `MCP_SERVICE_SECRET` (secret partagé vérifié par l'API), `LGM_API_URL` (Service interne de l'API, ex. `http://api.app.svc.cluster.local`), `MCP_CONSENT_URL` (page de consentement du front) | le MCP et l'API |
| `otlp` | `LOG_OTLP_ENDPOINT`, `LOG_OTLP_API_KEY` (collecteur de logs de la plateforme) | le MCP et l'application |

## Exemples

Dev, cluster `k8s.lagrowthmachine.xyz`, namespace `mcp`, cible la feature env `stable` :

```sh
helm upgrade --install mcp ./helm -n mcp -f helm/values-dev.yaml --set-string image.tag=pr-123
```

Preprod, k8sprod, namespace `mcp-preprod` :

```sh
helm upgrade --install mcp ./helm -n mcp-preprod -f helm/values-preprod.yaml --set-string image.tag=<sha court> --wait --timeout 10m
```

Prod, k8sprod, namespace `mcp`, deux réplicas :

```sh
helm upgrade --install mcp ./helm -n mcp -f helm/values-prod.yaml --set-string image.tag=<sha court> --wait --timeout 10m
```

Contrôle sans exposition, avant tout DNS :

```sh
kubectl -n mcp port-forward svc/mcp 3001:80
curl http://localhost:3001/health
```

Rendu à vide :

```sh
helm lint helm -f helm/values-dev.yaml
helm template mcp helm -f helm/values-preprod.yaml
```

## Contraintes

- `LGM_TOKEN_SECRET` doit garder sa valeur d'un déploiement à l'autre : les tokens émis aux connecteurs en dépendent. Pour une rotation, passer l'ancienne clé dans `LGM_TOKEN_SECRET_PREVIOUS`.
- L'API est appelée par son Service interne (`LGM_API_URL`), jamais par l'URL publique.
- Les sondes utilisent `/health`, qui répond sans appel sortant. `/health/ready` n'est pas utilisé.
