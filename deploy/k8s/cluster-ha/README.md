# K3s Cluster-HA Manifests

Declarative cluster-scoped HA resources for a 3-node K3s cluster.

## 1. Traefik & CoreDNS HA

Apply the Kustomize bundle to configure 3-replica Traefik (with hostname topology spread, pod anti-affinity, and PDB) and add a `PodDisruptionBudget` for CoreDNS:

```bash
kubectl apply -k deploy/k8s/cluster-ha
```

K3s's built-in `coredns.yaml` addon omits `spec.replicas` and already includes `topologySpreadConstraints` (`maxSkew: 1`, `kubernetes.io/hostname`), so scaling CoreDNS to 3 replicas persists across K3s restarts and places pods 1-1-1 across all 3 nodes:

```bash
kubectl -n kube-system scale deployment/coredns --replicas=3
kubectl -n kube-system rollout status deployment/coredns --timeout=120s
kubectl -n kube-system rollout status deployment/traefik --timeout=180s
```

Verify replica distribution and PDBs:

```bash
kubectl -n kube-system get pods -l 'app.kubernetes.io/name=traefik' -o wide
kubectl -n kube-system get pods -l 'k8s-app=kube-dns' -o wide
kubectl -n kube-system get pdb
```

## 2. CloudNativePG (CNPG) Operator (`v1.31.0`)

Install the pinned CloudNativePG operator (keep CRDs separate from application Kustomize bundles and use `--server-side` for large CRD schemas):

```bash
kubectl apply --server-side -f \
  https://raw.githubusercontent.com/cloudnative-pg/cloudnative-pg/release-1.31/releases/cnpg-1.31.0.yaml
kubectl -n cnpg-system rollout status deployment/cnpg-controller-manager --timeout=180s
```

If nodes pull exclusively from an internal registry mirror, mirror `ghcr.io/cloudnative-pg/cloudnative-pg:1.31.0` and `ghcr.io/cloudnative-pg/postgresql:16.16-minimal-bookworm` into your private registry and patch the operator Deployment image + your overlay's CNPG `Cluster.spec.imageName`.

## 3. Single-URL / Ingress VIP Guidance

Choose the L4/L7 ingress front-end mechanism supported by your network environment:

- **Cloud VPC (recommended)**: Provision a Cloud Load Balancer (CLB/NLB) targeting all 3 K3s nodes on `:80`/`:443` (or Traefik NodePorts) with HTTP/TCP health checks, and point your DNS record to the CLB.
- **Cloud VPC with HAVIP**: Allocate a cloud High-Availability Virtual IP (HAVIP) bound to all 3 node primary ENIs, then announce that allocated HAVIP via `kube-vip` (ARP mode) or `keepalived`. Do **not** run `kube-vip` ARP mode with an unallocated IP in a proxy-ARP cloud VPC SDN, as gratuitous ARP frames for unallocated IPs are dropped by the virtual switch.
- **Bare-metal L2 LAN**: Deploy `kube-vip` (`ghcr.io/kube-vip/kube-vip:v1.3.2`) in ARP mode on a dedicated static VIP in the node subnet.
