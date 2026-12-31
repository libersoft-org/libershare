/**
 * The files a download is filling with zeros now, by their whole path. Such a file is shorter than listed
 * although nobody changed it, and only its writer knows: once it stops before the end, it leaves the file empty.
 */
export const filesBeingAllocated: Set<string> = new Set<string>();
