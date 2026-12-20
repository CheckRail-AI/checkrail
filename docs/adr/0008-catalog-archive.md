# Catalog archive for Bundles and SkillPacks

Organizations retire **Bundles** and **SkillPacks** from the active **Catalog** via **Archive** — not hard delete. Archived items are hidden from default admin lists, excluded from pickers, and cannot receive new **SyncAssignments** or manifest references. Version history and blob artifacts are retained; **restore** (unarchive) brings the item back with the same slug.

**Archive does not change employee devices.** A **Bundle** with active **SyncAssignments** or a **SkillPack** referenced by a published **BundleVersion** must be unassigned/unlinked before archive succeeds. Devices keep their **Managed configuration** until assignments or bundle versions change.

**Hard delete** remains for draft-only mistakes (no published versions). Published history is never hard-deleted.

**Considered:** Auto-unassign on archive (rejected — surprise config changes on laptops). Hard delete for published items (rejected — audit and restore requirements). Archive as a version status (rejected — archive is catalog-level, not per **BundleVersion**).
