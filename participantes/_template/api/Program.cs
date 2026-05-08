using Microsoft.AspNetCore.Mvc;

var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();

// TODO: implemente os endpoints conforme INSTRUCOES.md.
// Os 501 abaixo existem só para o template subir e o load test poder rodar
// (com 100% de KO, o que é o "blank slate baseline" esperado).

app.MapPost("/shorten", ([FromBody] CreateRequest? _) => Results.StatusCode(StatusCodes.Status501NotImplemented));

app.MapGet("/r/{code}", (string code) => Results.StatusCode(StatusCodes.Status501NotImplemented));

app.MapGet("/stats/{code}", (string code) => Results.StatusCode(StatusCodes.Status501NotImplemented));

app.MapGet("/admin/contagem-codes", () => Results.Text("0", "text/plain"));

app.Run();

internal record CreateRequest(string Url);
