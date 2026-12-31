/**
 * The files a download is filling with zeros now, by their whole path. Such a file is shorter than listed
 * although nobody changed it, and only its writer knows: once it stops before the end, it leaves the file empty.
 */
export const filesBeingAllocated: Set<string> = new Set<string>();

/**
 * The files an allocation has yet to fill with zeros to the end, by their whole path. Their chunks no longer count
 * as downloaded: a verification that still finds the old data in one must not count them again.
 */
export const filesToBeFilled: Set<string> = new Set<string>();
