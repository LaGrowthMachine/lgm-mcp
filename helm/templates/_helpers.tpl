{{/*
Placement des pods sur un pool dedie : les noeuds du pool portent le label
dedicated=<pool> et le taint dedicated=<pool>:NoSchedule. Sans nodePool, rien n'est emis.
*/}}
{{- define "lgm-mcp-server.scheduling" -}}
{{- with .Values.nodePool -}}
nodeSelector:
  dedicated: {{ . | quote }}
tolerations:
  - key: dedicated
    operator: Equal
    value: {{ . | quote }}
    effect: NoSchedule
{{- end }}
{{- end }}

{{/* Annotation de redeploiement force, posee sur les pods quand .Values.redeploy est renseigne */}}
{{- define "lgm-mcp-server.redeployAnnotation" -}}
{{- with .Values.redeploy }}
redeploy: {{ . | quote }}
{{- end }}
{{- end }}

{{/* Labels de selection, communs au Deployment et au Service */}}
{{- define "lgm-mcp-server.selectorLabels" -}}
app: lgm-mcp-server
release: {{ .Release.Name }}
{{- end }}
