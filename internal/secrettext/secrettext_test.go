package secrettext

import (
	"strings"
	"testing"
)

func TestCredentialDetection(t *testing.T) {
	value := strings.Repeat("z4", 18)
	for _, tc := range []struct{ refuse, allow string }{
		{"Authorization: Bearer " + value, "missing token: requests now fail"},
		{"sk" + "_live_" + value, "password: <your-password>"},
		{"hf" + "_" + value, "token = process.env.TOKEN"},
		{"_auth" + "Token=" + value, "postgres://user:password@localhost/db"},
		{"GITHUB" + "_TOKEN=" + value, "AKIAIOSFODNN7" + "EXAMPLE"},
		{"client" + "_secret=" + value, "sha256:" + strings.Repeat("b", 64)},
		{"https://" + value + "@host.test/repo", strings.Repeat("a", 40)},
		{"password: " + value, "GITHUB_TOKEN=$GITHUB_TOKEN"},
		{`"api_key": "` + value + `"`, "token = ${TOKEN}"},
		{"password=P@" + "ssw0rd!2024xyz", "token: required"},
		{"password: hun" + "ter2hunter2 for staging", "token = getToken()"},
		{"token: " + strings.Repeat("a8f3", 5) + " was used", "password=${DB_PASSWORD}"},
		{"token=process.env." + "ghp_" + value, "https://user:${TOKEN}@host"},
		{"NPM" + "_TOKEN=" + value, "missing token: requests now fail"},
		{"DB" + "_PASSWORD=" + value, "password: <your-password>"},
		{"access" + "_token=" + value, "token = process.env.TOKEN"},
		{"AWS_SECRET" + "_ACCESS_KEY=" + value, "AKIAIOSFODNN7" + "EXAMPLE"},
		{"Authorization: Basic " + value, "postgres://user:password@localhost/db"},
		{"", "token: required."},
		{"", "token: required, string"},
		{"", "`token: string`"},
		{"", "secret: none)"},
		{"", "password: 8+ characters"},
		{"", "token: 5 minutes"},
		{"", "token: ${{secrets.GITHUB_TOKEN}}"},
		{"", "token: ${{ secrets.GITHUB_TOKEN }}"},
		{"", "password: config.password"},
		{"", "token = req.body.token"},
		{"", "token = short7"},
		{"https://" + value + "@bitbucket.org/acme/app", "https://name@bitbucket.org/acme/app"},
		{"https://ghp_" + value + "@github.com/acme/app", "https://git@github.com/acme/app"},
		{"SECRET" + "_KEY=" + value, "token: required!"},
		{"STRIPE_SECRET" + "_KEY=" + value, "secret: none)."},
		{`"Authorization": "Bearer ` + value + `"`, "token: refresh_token"},
		{"password=Summer" + "1!", "token: refresh-token"},
		{"password=$um" + "mer2024abc", "token = $NAME"},
	} {
		if tc.refuse != "" && (!MatchString(tc.refuse) || Diagnostic(tc.refuse) == tc.refuse) {
			t.Error("missed a credential shape")
		}
		if MatchString(tc.allow) || Diagnostic(tc.allow) != tc.allow {
			t.Errorf("refused ordinary text: %s", tc.allow)
		}
	}
}
