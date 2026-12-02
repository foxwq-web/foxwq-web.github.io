Feel free to open issues. Not sure about PRs. As I said in README.md, I have no interest in reading any of this code. If you want to contribute, your best bet is probably to open an issue with the prompt.

## Production deployment

Set **Source** to **GitHub Actions** under **Build and deployment** in the [repository’s Pages settings](https://github.com/foxwq-web/foxwq-web.github.io/settings/pages). Branch publishing runs independently of CI and can publish the repository README to the site.

The Verify workflow on `main` deploys the Cloudflare proxy after verification and visual tests pass. After the proxy deploy succeeds, it publishes the app artifact from that same run to GitHub Pages. After changing the Pages source, run **Verify** from `main` to publish the app.
