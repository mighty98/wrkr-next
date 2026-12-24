#!/usr/bin/perl
use strict;
use warnings;

my $db = $ARGV[0];
my $out = `pg_dump $db`;
system('pg_dump', $db);
print $out;
