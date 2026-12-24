FROM mcr.microsoft.com/dotnet/sdk:8.0 AS build
WORKDIR /src
COPY Rates.csproj .
RUN dotnet restore
COPY Program.cs appsettings.json ./
RUN dotnet publish -c Release -o /out --no-restore
FROM mcr.microsoft.com/dotnet/aspnet:8.0
COPY --from=build /out /app
WORKDIR /app
ENTRYPOINT ["dotnet", "/app/Rates.dll"]
