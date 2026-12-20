export interface CatalogUsageItem {
  label: string
  href: string
}

export interface SyncAssignmentBlocker {
  type: 'sync_assignment'
  assignmentId: string
  bundleVersionId: string
  bundleVersion: number
  targetType: 'team' | 'all_members' | 'manual_cohort'
  targetId: string | null
  teamName: string | null
}

export interface BundleReferenceBlocker {
  type: 'bundle_reference'
  bundleId: string
  bundleSlug: string
  bundleDisplayName: string
  bundleVersionId: string
  bundleVersion: number
}

export type ArchiveBlocker = SyncAssignmentBlocker | BundleReferenceBlocker
