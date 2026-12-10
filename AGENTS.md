# Notes for agents

## Production

- **Where:** the pork3s Kubernetes cluster (the default kubeconfig context, `admin@main`). Namespace `default`, StatefulSet `big10survivor`, pod `big10survivor-0`, Service on port 3002. Public at https://survivor.porkboi.io through Cloudflare Tunnel and Envoy Gateway (`envoy-external`).
- **Config:** `kubernetes/apps/default/big10survivor/app/helmrelease.yaml` in the `jimmy-ungerman/pork3s` repo (cloned at `~/code/projects/pork3s`). Flux applies it; secrets come from the ExternalSecret next to it.
- **Data:** SQLite at `/app/data/big10survivor.db`, on the PVC `config-big10survivor-0` (`ceph-block`, ReadWriteOnce).

## Rules for prod

- **Read only.** `kubectl get`, `describe` and `logs` are fine. Use `exec` only for commands that read (`ls`, `cat`), never ones that write.
- **Never change the cluster directly:** no `apply`, `edit`, `patch`, `delete`, `scale` or `rollout restart`, and never write to the prod database. The kubeconfig has admin rights, so nothing but these rules stops you.
- **Deploys** are a PR in pork3s that bumps the image tag (with its digest) in the helmrelease. Leave the merge to Jimmy. On every bump, check `TRUST_PROXY` is still set, and read the downgrade notes at the top of the helmrelease before rolling back.
- **Don't guess about prod.** Read it from the cluster before stating it.

## Testing against real data

`data/prod-snapshot.db` is a local copy of prod (gitignored). The app migrates any database it opens, so copy the snapshot and point `DB_PATH` at the copy rather than at the snapshot itself.
