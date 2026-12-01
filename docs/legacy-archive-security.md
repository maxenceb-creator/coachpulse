# Garanties de sécurité des archives legacy

L’archivage est une transaction atomique exécutée par un client authentifié. La clé source n’est retirée de `coachpulse_common_base` que dans la transaction qui crée le manifeste, tous les chunks et la référence immuable. Les Rules refusent les chunks manquants, les références modifiées ou supprimées, la réintroduction d’une clé archivée, ainsi que la suppression du document source ou des documents d’archive.

Le client calcule SHA-256 sur chaque chunk et sur l’enveloppe complète. Il vérifie ces empreintes lors de la restauration et avant de réutiliser une archive préexistante. Une archive préexistante incomplète ou corrompue bloque donc le retrait de la source pour ce client et laisse la synchronisation en attente.

## Limite explicite de confiance

Firestore Rules ne calcule pas SHA-256 et ne peut pas démontrer que `data`, `sha256` et `sourceSha256` correspondent. Elle valide uniquement l’identité, la forme, les bornes, l’atomicité et l’immuabilité des documents. Un client authentifié compromis peut déclarer des empreintes mensongères. L’intégrité cryptographique obtenue est donc une garantie côté client honnête, pas une attestation serveur.

Une attestation cryptographique opposable à un client compromis nécessiterait une procédure serveur de confiance qui reconstitue les chunks, calcule les empreintes, puis effectue ou autorise le retrait. Cette PR n’ajoute pas une telle infrastructure.

## Bornes Firestore

La limite est de 4 chunks de 256 Kio pour une source de 1 Mio au maximum. La validation d’un retrait consulte un manifeste et au plus quatre chunks, soit cinq accès documentaires, sous la limite Firestore de dix accès pour une écriture et sous le plafond de 1 000 expressions des Rules observé avec l’émulateur. Le client refuse aussi une transaction dont l’ensemble des nouvelles archives demanderait plus de dix accès documentaires. Les transactions multi-archives compactes restent possibles ; une combinaison dépassant ce budget échoue atomiquement sans retrait de source.
