package shortener

import io.gatling.core.Predef._
import io.gatling.core.feeder.BatchableFeederBuilder
import io.gatling.http.Predef._

import scala.concurrent.duration._
import scala.util.Random

class ShortenerSimulation extends Simulation {

  // -----------------------------------------------------------------------
  // Configuração
  // -----------------------------------------------------------------------

  private val baseUrl: String =
    sys.env.getOrElse("TARGET_BASE_URL", "http://localhost:9999")

  private val httpProtocol = http
    .baseUrl(baseUrl)
    .acceptHeader("application/json")
    .userAgentHeader("praxi-shortener-stress/1.0")
    .disableFollowRedirect          // Queremos validar o 301, não seguir
    .shareConnections
    .maxConnectionsPerHost(200)

  // -----------------------------------------------------------------------
  // Feeders
  // -----------------------------------------------------------------------

  // URLs aleatórias para POSTs. Hosts variados exercitam top_referers.
  private val urlPool: BatchableFeederBuilder[String] =
    csv("data/url-pool.csv").random

  // Codes pré-seeded (gerados em runner/seed.sh).
  // Se o arquivo estiver vazio (template ainda em 501), os requests batem em /r/__missing__.
  private val seedCodesFeeder: Iterator[Map[String, String]] = {
    val file = new java.io.File("/opt/gatling/user-files/simulations/shortener/data/seed.csv")
    if (file.exists() && file.length() > 0) {
      csv("data/seed.csv").random.apply()
    } else {
      Iterator.continually(Map("code" -> "__missing__", "url" -> "https://example.com"))
    }
  }

  // Referer pool: simula um pequeno ecossistema de origens
  private val refererPool = Vector(
    "https://twitter.com/feed",
    "https://news.ycombinator.com/",
    "https://www.reddit.com/r/programming",
    "https://github.com/lucasbagrt",
    "https://duckduckgo.com/?q=praxi",
    ""    // Direct (sem referer)
  )
  private def randomReferer(): String = refererPool(Random.nextInt(refererPool.size))

  // -----------------------------------------------------------------------
  // Requests
  // -----------------------------------------------------------------------

  private val postShorten = exec(
    http("shorten")
      .post("/shorten")
      .body(StringBody("""{"url":"#{url}"}""")).asJson
      .check(status.in(201, 422))   // 201 esperado; 422 aceito p/ URLs deliberadamente inválidas
  )

  private val getRedirect = feed(seedCodesFeeder).exec { session =>
    session.set("referer", randomReferer())
  }.exec(
    http("r-redirect")
      .get("/r/#{code}")
      .header("Referer", "#{referer}")
      .check(status.in(301, 404))
  )

  private val getStats = feed(seedCodesFeeder).exec(
    http("stats")
      .get("/stats/#{code}")
      .check(status.in(200, 404))
  )

  // -----------------------------------------------------------------------
  // Scenarios
  // -----------------------------------------------------------------------

  // Mistura: 60% redirect, 30% post, 10% stats — randomSwitch garante o peso
  private val mixedScenario = scenario("Encurtador - mix")
    .feed(urlPool)
    .randomSwitch(
      60.0 -> getRedirect,
      30.0 -> postShorten,
      10.0 -> getStats
    )

  // -----------------------------------------------------------------------
  // Setup (4 fases medidas; seed roda fora do Gatling, em runner/seed.sh)
  // -----------------------------------------------------------------------

  setUp(
    mixedScenario.inject(
      // Ramp-up: 0 → 1.000 rps em 30s
      rampUsersPerSec(1).to(1000).during(30.seconds),
      // Steady: 1.000 rps por 90s
      constantUsersPerSec(1000).during(90.seconds),
      // Burst: 2.000 rps por 30s
      constantUsersPerSec(2000).during(30.seconds),
      // Cooldown: 1.000 → 0 em 30s
      rampUsersPerSec(1000).to(1).during(30.seconds)
    )
  ).protocols(httpProtocol)
   .maxDuration(4.minutes)   // safety net
}
