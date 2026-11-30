# GyMMS — Gym Membership Management System

**Member check-ins, payments, and business reporting in one web app.**

GyMMS helps gym owners and front-desk staff handle the work that happens every day: registering members, checking them in, renewing memberships, and taking payments. It turns those records into dashboards for revenue, attendance, and retention. Designed for gyms in the Philippines, it uses Philippine pesos and Asia/Manila time.

Visit the live GyMMS website: [gymms.k1taru.space](https://gymms.k1taru.space/)

[Get started](#get-started) · [Read the documentation](#documentation)

## What GyMMS does

- **Manage members:** Register members, maintain profiles and photos, and see membership status and expiry dates.
- **Run the front desk:** Check members in and out, handle walk-ins, and process renewals.
- **Take payments:** Record cash payments and, when configured, offer PayMongo QR Ph checkout. Provider confirmation is required before a live digital payment is recorded or a membership is updated.
- **Trace each sale:** Search transactions by customer, date, and payment method. Payment records retain the member, plan, and staff processor details from the time of sale.
- **Understand performance:** Explore charts for revenue, attendance, membership trends, retention, and payment methods; owners can review completed sales by processor.
- **Control access:** Give staff the tools for daily operations while reserving account management and pricing controls for owners.

## Tech stack

![Python](https://img.shields.io/badge/Python-3776AB?logo=python&logoColor=white)
![Django](https://img.shields.io/badge/Django-092E20?logo=django&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-4169E1?logo=postgresql&logoColor=white)
![JavaScript](https://img.shields.io/badge/JavaScript-F7DF1E?logo=javascript&logoColor=black)
![Chart.js](https://img.shields.io/badge/Chart.js-FF6384?logo=chartdotjs&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-2496ED?logo=docker&logoColor=white)
![Cloudflare](https://img.shields.io/badge/Cloudflare-F38020?logo=cloudflare&logoColor=white)
![GitHub Actions](https://img.shields.io/badge/GitHub%20Actions-2088FF?logo=githubactions&logoColor=white)

| Area | How it fits together |
| --- | --- |
| Application | Python and Django, with server-rendered templates and JavaScript Fetch for dynamic interactions |
| Data and reporting | PostgreSQL with Psycopg 3; Chart.js for interactive dashboards |
| Payments | PayMongo QR Ph API, signed webhooks, and a background payment worker |
| Hosting | Gunicorn and WhiteNoise in Docker Compose, with Cloudflare Tunnel providing public HTTPS |
| Releases | GitHub Actions, GitHub Container Registry, and Cosign for signed container images |

## Get started

For a fresh installation, use Docker Engine with Compose on Linux. A Raspberry Pi needs a 64-bit OS. From the project root:

```bash
cp .env.example .env
chmod 600 .env
sudo install -d -o 10001 -g 10001 -m 0750 media
```

Set a private database password and Django secret key in `.env`, then start the services and create an owner account:

```bash
docker compose config --quiet
docker compose build web
docker compose up -d --wait db
docker compose run --rm initialize
docker compose run --rm --no-deps web python manage.py createsuperuser
docker compose up -d --wait web payment-worker
```

Open [localhost:8000](http://localhost:8000/) on the Docker host. Create membership pricing in the owner interface before using it. There are no seeded login credentials.

For key generation, configuration, and optional sample pricing, follow the [setup guide](docs/setup.md). Existing installations should follow the [PostgreSQL 18 cutover instructions](docs/docker.md#cutover-from-postgresql-16) before using this Compose configuration.

## Deployment

GyMMS is self-hosted on a 64-bit Raspberry Pi. Docker Compose runs PostgreSQL, the web application, and a payment worker; an initialization service applies migrations. Database storage and member photos persist separately from the application containers. The web service listens on the host's loopback interface, PostgreSQL stays on a private container network, and Cloudflare Tunnel provides public HTTPS.

The release workflow builds and tests ARM64 and AMD64 images, then publishes signed releases to GitHub Container Registry. A host deployment service can verify a release, back up data, and apply the update. The [CI/CD guide](docs/ci-cd.md) covers setup and deployment status.

## Tests

With Python 3.14 and the dependencies in `requirements.txt` installed, run the isolated SQLite suite:

```bash
python manage.py makemigrations --check --dry-run --settings=config.test_settings
python manage.py test --settings=config.test_settings
```

The [setup guide](docs/setup.md#tests) also covers the JavaScript payment widget tests and the PostgreSQL test suite. SQLite does not exercise PostgreSQL locking or concurrency.

## Documentation

- [Setup and configuration](docs/setup.md) — environment variables, local setup, and tests
- [Docker operations](docs/docker.md) — backups, recovery, and upgrades
- [PayMongo payments](docs/paymongo.md) — QR checkout configuration and operations
- [CI/CD and signed releases](docs/ci-cd.md) — release pipeline and host deployment
- [Metrics dashboard](metrics/README.md) — reporting features

## License

Distributed under the [MIT License](LICENSE).
