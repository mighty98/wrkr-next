FROM ruby:3.3-slim
WORKDIR /app
RUN gem install --no-document sinatra:4.1.1 rackup:2.2.1 webrick:1.9.1
COPY app.rb .
COPY lib lib
EXPOSE 8080
CMD ["ruby", "app.rb"]
