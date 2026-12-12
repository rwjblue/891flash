package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"os"
	"strings"
	"time"

	"go.bug.st/serial"
)

// Return the exact bytes checked here. Never reopen the file after preflight.
func prepareImage(path, target, expected string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if target == "dsp" {
		err = validateDSP(data)
	} else {
		err = validateImage(data, target)
	}
	if err != nil {
		return nil, err
	}
	actual := fmt.Sprintf("%s:%x", target, sha256.Sum256(data))
	if expected != "" && strings.ToLower(expected) != actual {
		return nil, fmt.Errorf("target or SHA-256 mismatch: got %s; expected BOARD:SHA256 for the final image", actual)
	}
	if expected == "" {
		fmt.Printf("Prepared image %s (no trusted digest supplied)\n", actual)
	} else {
		fmt.Printf("Prepared image matches trusted SHA-256: %s\n", actual)
	}
	return data, nil
}

// Only called after the final programming ACK, on the same open port.
func verifyProgrammed(port serial.Port, image []byte, readback bool) error {
	// A malformed completion is terminal. A different but well-framed
	// total still permits the requested same-session byte comparison.
	reported, err := stepCompletion(port)
	if err != nil {
		return err
	}
	raw := byteSum(image)
	sums := fmt.Sprintf("User MAT 0x%08X, raw image 0x%08X", reported, raw)
	fmt.Println("  " + sums)
	result := "No readback requested."
	if readback {
		if err := verifyReadback(port, image); err != nil {
			return fmt.Errorf("%s; %w", sums, err)
		}
		result = "Readback matched all 384 KiB byte for byte."
	}
	if reported != raw {
		return fmt.Errorf("%s User MAT sum mismatch: %s. Verification unresolved; stop. Do not retry or advance boards.", result, sums)
	}
	if readback {
		fmt.Println(result)
	} else {
		fmt.Println("User MAT checksum only; flash contents were not read back.")
	}
	return nil
}

func verifyReadback(port serial.Port, image []byte) error {
	fmt.Println("Experimental User MAT readback; keep power on until complete.")
	for addr := 0; addr < firmwareSize; addr += readSize {
		if err := compareBlock(port, addr, image[addr:addr+readSize]); err != nil {
			return fmt.Errorf("readback failed at 0x%05X: %w", addr, err)
		}
		if (addr+readSize)%(32*readSize) == 0 {
			fmt.Printf("  Read back %d / %d bytes\n", addr+readSize, firmwareSize)
		}
	}
	return nil
}

// REJ09B0413-0200 p. 1095. Unlike an inquiry, the reply has a four-byte
// count. Never allocate or read based on an untrusted count from the device.
const readSize = 1024

func compareBlock(port serial.Port, addr int, want []byte) error {
	req := []byte{0x52, 9, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0} // User MAT, address, count, checksum
	binary.BigEndian.PutUint32(req[3:7], uint32(addr))
	binary.BigEndian.PutUint32(req[7:11], readSize)
	req[11] = checksum(req[:11])
	if err := send(port, req...); err != nil {
		return err
	}
	// A 1 KiB reply at PANEL's 19200 baud takes about 0.6 s. Share a
	// single deadline across all parts of this reply, including partial reads.
	deadline := time.Now().Add(3 * time.Second)
	read := func(n int) ([]byte, error) {
		b, err := recv(port, n, time.Until(deadline))
		if err == nil && len(b) != n {
			return nil, fmt.Errorf("timeout or truncated read reply")
		}
		return b, err
	}
	marker, err := read(1)
	if err != nil {
		return err
	}
	if marker[0] != 0x52 {
		return fmt.Errorf("memory read rejected or unsupported (reply 0x%02X)", marker[0])
	}
	count, err := read(4)
	if err != nil {
		return err
	}
	if binary.BigEndian.Uint32(count) != readSize {
		return fmt.Errorf("invalid read count %d", binary.BigEndian.Uint32(count))
	}
	body, err := read(readSize + 1)
	if err != nil {
		return err
	}
	if checksum(marker)+checksum(count)+checksum(body) != 0 {
		return fmt.Errorf("bad read reply checksum")
	}
	if !bytes.Equal(body[:readSize], want) {
		return fmt.Errorf("flash data mismatch")
	}
	return nil
}
