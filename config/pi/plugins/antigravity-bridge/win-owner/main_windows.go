// Verify the profile, conversations directory, database and any live sidecars.
package main

import (
	"os"

	"golang.org/x/sys/windows"
)

func main() {
	token := windows.GetCurrentProcessToken()
	user, err := token.GetTokenUser()
	if err != nil || len(os.Args) < 4 {
		os.Exit(1)
	}
	for i, path := range os.Args[1:] {
		p, err := windows.UTF16PtrFromString(path)
		if err != nil {
			os.Exit(1)
		}
		attrs, err := windows.GetFileAttributes(p)
		if err != nil || attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 || (attrs&windows.FILE_ATTRIBUTE_DIRECTORY != 0) != (i < 2) {
			os.Exit(1)
		}
		sd, err := windows.GetNamedSecurityInfo(path, windows.SE_FILE_OBJECT, windows.OWNER_SECURITY_INFORMATION)
		if err != nil {
			os.Exit(1)
		}
		owner, _, err := sd.Owner()
		if err != nil || owner == nil {
			os.Exit(1)
		}
		// Elevated agy can create Administrators-owned SQLite files. Both parent
		// directories must still belong to the user running the bridge.
		if !owner.Equals(user.User.Sid) && !(i >= 2 && token.IsElevated() && owner.IsWellKnown(windows.WinBuiltinAdministratorsSid)) {
			os.Exit(1)
		}
	}
}
