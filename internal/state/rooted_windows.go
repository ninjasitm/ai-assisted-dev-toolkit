package state

import (
	"os"
	"syscall"
	"unsafe"
)

// Redirects covers links, junctions, mounted volumes and other reparse points.
func Redirects(info os.FileInfo) bool {
	data, ok := info.Sys().(*syscall.Win32FileAttributeData)
	return !ok || data.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT != 0
}

var (
	ntOpenFile  = syscall.NewLazyDLL("ntdll.dll").NewProc("NtOpenFile")
	ntToDOS     = syscall.NewLazyDLL("ntdll.dll").NewProc("RtlNtStatusToDosError")
	setFileInfo = syscall.NewLazyDLL("kernel32.dll").NewProc("SetFileInformationByHandle")
)

func unlinkKind(parent *os.File, name string, info os.FileInfo) error {
	text, err := syscall.UTF16FromString(name)
	if err != nil {
		return err
	}
	s := struct {
		Length, MaximumLength uint16
		Buffer                *uint16
	}{uint16(2 * (len(text) - 1)), uint16(2 * len(text)), &text[0]}
	attr := struct {
		Length        uint32
		Root          syscall.Handle
		Name          unsafe.Pointer
		Attributes    uint32
		Security, QoS uintptr
	}{Root: syscall.Handle(parent.Fd()), Name: unsafe.Pointer(&s)}
	attr.Length = uint32(unsafe.Sizeof(attr))
	var handle syscall.Handle
	var statusBlock [2]uintptr
	const (
		deleteAccess        = 0x10000
		nonDirectoryFile    = 0x40
		directoryFile       = 1
		openReparsePoint    = 0x200000
		fileDispositionInfo = 4
	)
	options := uintptr(nonDirectoryFile)
	if data := info.Sys().(*syscall.Win32FileAttributeData); data.FileAttributes&syscall.FILE_ATTRIBUTE_DIRECTORY != 0 {
		options = directoryFile
	}
	const share = syscall.FILE_SHARE_READ | syscall.FILE_SHARE_WRITE | syscall.FILE_SHARE_DELETE
	status, _, _ := ntOpenFile.Call(uintptr(unsafe.Pointer(&handle)), deleteAccess,
		uintptr(unsafe.Pointer(&attr)), uintptr(unsafe.Pointer(&statusBlock[0])), share, options|openReparsePoint)
	if int32(status) < 0 {
		code, _, _ := ntToDOS.Call(status)
		return syscall.Errno(code)
	}
	defer syscall.CloseHandle(handle)
	remove := byte(1)
	if ok, _, err := setFileInfo.Call(uintptr(handle), fileDispositionInfo, uintptr(unsafe.Pointer(&remove)), 1); ok == 0 {
		return err
	}
	return nil
}

func folderID(f *os.File) ([2]uint64, error) {
	var info syscall.ByHandleFileInformation
	err := syscall.GetFileInformationByHandle(syscall.Handle(f.Fd()), &info)
	return [2]uint64{uint64(info.VolumeSerialNumber), uint64(info.FileIndexHigh)<<32 | uint64(info.FileIndexLow)}, err
}
