const http = require("http")

const options = {
  host: "localhost",
  port: process.env.PORT || "3000",
  path: "/api/health",
  timeout: 5000,
}

setTimeout(() => {
  const request = http.request(options, res => {
    console.log(`STATUS: ${res.statusCode}`)
    if (res.statusCode === 200) {
      process.exit(0)
    } else {
      process.exit(1)
    }
  })

  request.on("error", function (err) {
    console.error("Startup health check failed:", err.message)
    process.exit(1)
  })

  request.end()
}, 5000)
