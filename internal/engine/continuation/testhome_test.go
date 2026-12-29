package continuation

import (
	"os"
	"testing"

	"github.com/ninjasitm/ai-assisted-dev-toolkit/internal/testhome"
)

func TestMain(m *testing.M) { os.Exit(testhome.Run(m.Run)) }
